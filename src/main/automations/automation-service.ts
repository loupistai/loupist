import { lifecycle } from '../core-desktop/lifecycle-coordinator'
import { tickListeners } from './tick-listeners'
import { admitImmediate, failedLaunch, isLatestDue } from './run-history/run-admission'
import type { Store } from '../persistence/loading-store/store'
import {
  isFinalAutomationRunStatus,
  type AutomationDispatchResult,
  type AutomationPrecheckResult,
  type AutomationRun,
  type AutomationRequest,
  type AutomationRunStarter
} from '../../shared/automations/history/automation-run'
import type { Automation } from '../../shared/automations/automation-definition'
import {
  captureLegacyRunTarget,
  resolveAutomationRunTarget,
  type AutomationRunTargetResult
} from './ownership/run-target-resolution'
import { writeAutomationRunUsage } from './run-history/run-usage-collection'
import type * as Launch from './launch/automation-launch'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'
import { createCoalescingKeyedRunner } from '../../shared/concurrency/coalescing-keyed-runner'
import { clearAutomationDispatchTokens } from './ownership/dispatch-tokens'
import { AutomationRunCompletionWatcher } from './observation/run-completion-watcher'
import {
  deferRestarts,
  holdRestartCatchUp,
  settleRestartCatchUp,
  type RestartCatchUp
} from './dispatch/automation-restart-catch-up'
import { createAutomationRunWriter, type AutomationRunWriter } from './run-history/run-writer'
import { reportAutomationScheduleDrift } from './dispatch/schedule-drift-report'
import * as refusal from './dispatch/dispatch-refusal'
import type { RunTerminalRetention } from './terminal-retention/run-terminal-retention'
import { AutomationWakeGate } from './dispatch/automation-wake-settle'
import type { AutomationsChangedPayload } from '../../shared/remote-runtime/session-graph/runtime-client-events'
import type { AutomationRunEvent } from '../../shared/automation-event-triggers'
import {
  runForEvent,
  type AutomationOnceEffects,
  type AutomationTriggerRunContext,
  type EventRunOptions
} from './automation-trigger-runs'
import { runDueAutomations } from './automation-due-runs'
import type { AutomationServiceOptions } from './automation-service-options'

const DEFAULT_TICK_MS = 60 * 1000

export class AutomationService {
  private readonly tickMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly duePasses = createCoalescingKeyedRunner<void>()
  private stopped = false
  private dispatchGeneration = 0
  private readonly allowRemoteHostScheduling: boolean
  /** Settled by the first admitted pass: held rows rerun within Grace, stranded owners hear of it. */
  private restartCatchUp: RestartCatchUp | null = null
  private readonly automationLanes = new Map<string, Promise<void>>()
  /** Shares this service's lanes and tick; `drain` closes unused completed run terminals. */
  readonly runTerminalRetention: RunTerminalRetention | null
  /** A bot's waits: their cards in its Chat, their expiry and removal. */
  once: AutomationOnceEffects | null = null
  /** Other schedules on this tick, such as bots' Look around; called while the scheduler runs. */
  onTick: (() => void) | null = null
  private readonly ticks = tickListeners()
  readonly addTickListener = this.ticks.add
  private readonly runs: AutomationRunWriter
  private readonly completionWatcher: AutomationRunCompletionWatcher | null
  /** Desktop automation traffic holds this lease to defer queued external probes. */
  externalProbePriority: (<T>(run: () => T) => T) | null = null
  readonly wakeGate = new AutomationWakeGate()

  constructor(
    private readonly store: Store,
    private readonly opts: AutomationServiceOptions = {}
  ) {
    this.tickMs = opts.tickMs ?? DEFAULT_TICK_MS
    this.allowRemoteHostScheduling = opts.allowRemoteHostScheduling ?? false
    this.runs = createAutomationRunWriter(store, opts.onAutomationsChanged ?? null)
    this.completionWatcher = opts.terminalObserver
      ? new AutomationRunCompletionWatcher({
          observer: opts.terminalObserver,
          readRun: (automationId, runId) =>
            this.store.listAutomationRuns(automationId).find((entry) => entry.id === runId) ?? null,
          markDispatchResult: (result) => this.markDispatchResult(result),
          isHostQuitting: opts.isHostQuitting
        })
      : null
    this.runTerminalRetention = opts.runTerminalRetention?.(this) ?? null
  }

  publishAutomationsChanged(payload: AutomationsChangedPayload = {}): void {
    this.opts.onAutomationsChanged?.(payload)
  }

  start(): void {
    if (this.timer) {
      return
    }
    this.stopped = false
    this.timer = setInterval(() => {
      if (!lifecycle.sealed && !this.opts.isBackgroundSuspended?.()) {
        this.ticks.notify(this.onTick)
      }
      void this.evaluateDueRuns()
      void this.runTerminalRetention?.sweep()
    }, this.tickMs)
    const { reconciled, catchUp } = holdRestartCatchUp(this.store, Boolean(this.completionWatcher))
    this.restartCatchUp = catchUp
    // Settles unclaimed pending rows before catch-up could claim one again.
    this.completionWatcher?.reconcileRetainedRuns(reconciled)
    reportAutomationScheduleDrift(this.store.listAutomations())
    if (this.availableLauncher()) {
      void this.evaluateDueRuns()
    }
  }

  stop(): void {
    this.stopped = true
    this.dispatchGeneration += 1
    this.completionWatcher?.dispose()
    clearInterval(this.timer ?? undefined)
    this.timer = null
  }

  async runNow(
    automationId: string,
    startedBy?: AutomationRunStarter,
    trigger: 'manual' | 'event' = 'manual',
    origin: AutomationRequest = {}
  ): Promise<AutomationRun> {
    lifecycle.assertOpen()
    return admitImmediate(this.store, this.triggerRunContext(), this.allowRemoteHostScheduling, {
      automationId,
      trigger,
      origin,
      startedBy
    })
  }

  /** Detached so due runs start together; every failure after createRun settles the row. */
  private launchInLane(
    automation: Automation,
    run: AutomationRun,
    target: AutomationRunTargetResult,
    generation: number,
    afterCreate?: () => Promise<unknown>
  ): void {
    void (async () => {
      // A blocked lane must not defer the schedule advance.
      await afterCreate?.()
      await this.requestDispatch(automation, run, target, generation)
    })()
      .catch((error: unknown) => this.recordFailedLaunch(run, generation, error))
      .catch((writeError: unknown) =>
        console.error('[automations] could not record a failed launch', writeError)
      )
  }

  /** Only an unlaunched run of this generation fails; a flush error after launch is not a launch failure. */
  private recordFailedLaunch(run: AutomationRun, generation: number, error: unknown) {
    if (!this.stopped && generation === this.dispatchGeneration) {
      const failure = failedLaunch(this.store, run, error)
      if (failure) {
        return this.markDispatchResult(failure)
      }
    }
    return undefined
  }

  /** One run per source event; null when the automation no longer takes it (removed, paused, trigger gone). */
  runForEvent(automationId: string, event: AutomationRunEvent, gate?: EventRunOptions) {
    if (lifecycle.sealed || this.opts.isBackgroundSuspended?.()) {
      return Promise.resolve(null)
    }
    return runForEvent(this.triggerRunContext(0, gate), automationId, event, gate)
  }

  async recordRefusedRun(automationId: string): Promise<void> {
    const automation = this.store.listAutomations().find((entry) => entry.id === automationId)
    if (automation) {
      await refusal.recordRefusedAutomationRun({
        store: this.store,
        runs: this.runs,
        automation,
        allowRemoteHostScheduling: this.allowRemoteHostScheduling
      })
    }
  }

  async runPrecheck(automationId: string, runId: string): Promise<AutomationPrecheckResult | null> {
    const { runAutomationRequestPrecheck } = await import('./dispatch/automation-dispatch-request')
    return runAutomationRequestPrecheck(this.store, automationId, runId, (automation) =>
      this.resolveTarget(automation)
    )
  }

  async markDispatchResult(result: AutomationDispatchResult): Promise<AutomationRun> {
    const { run, committed } = await this.runs.commitRun(result)
    if (!committed) {
      return run
    }
    clearAutomationDispatchTokens(run.automationId, run.id)
    if (!isFinalAutomationRunStatus(run.status)) {
      if (run.status === 'dispatched') {
        this.completionWatcher?.watch(run)
      }
      return run
    }
    this.completionWatcher?.forget(run.id)
    if (this.timer && !this.stopped && isLatestDue(this.store, run.automationId)) {
      void this.evaluateDueRuns()
    }
    // Duplicate completion effects must not recalculate usage with a later attribution window.
    if (run.usage) {
      return run
    }
    return await writeAutomationRunUsage({
      store: this.store,
      runs: this.runs,
      run,
      claudeUsage: this.opts.claudeUsage ?? null,
      codexUsage: this.opts.codexUsage ?? null
    })
  }

  /** A tick during a pass queues one more pass at that tick's time; later ticks replace it, so a pass spanning two or more ticks catches up only the newest one. */
  private evaluateDueRuns(): Promise<void> {
    const now = Date.now()
    return this.duePasses('due', 'due', async () => {
      // A run started in a dark wake is cut off by the next sleep.
      if (lifecycle.sealed || this.stopped || !this.wakeGate.admits(this.store)) {
        return
      }
      const generation = this.dispatchGeneration
      if (this.availableLauncher()) {
        this.completionWatcher?.markTerminalSurfaceReady()
      }
      const pass = {
        ctx: this.triggerRunContext(this.wakeGate.takeDelayMs(now, this.tickMs)),
        now,
        isActive: () =>
          !lifecycle.sealed && !this.stopped && generation === this.dispatchGeneration,
        captureTarget: (listed: Automation) =>
          captureLegacyRunTarget(this.store, listed, this.allowRemoteHostScheduling),
        alert: (automation: Automation) => this.opts.onRunNotLaunched?.(automation)
      }
      const catchUp = this.restartCatchUp
      this.restartCatchUp = deferRestarts(pass.ctx, catchUp)
      await settleRestartCatchUp(catchUp, pass)
      await runDueAutomations(pass)
    }).catch((error: unknown) => console.error('[automations] scheduler pass failed', error))
  }

  /** Captures the dispatch generation, so a stop() while it waits cancels the launch. */
  private triggerRunContext(delayMs = 0, gate?: EventRunOptions): AutomationTriggerRunContext {
    const signalCurrent = gate && 'current' in gate ? gate.current : undefined
    const generation = this.dispatchGeneration
    return {
      store: this.store,
      runs: this.runs,
      isBackgroundSuspended: this.opts.isBackgroundSuspended,
      wakeGateDelayMs: delayMs,
      inLane: (automationId, operation) => this.runInAutomationLane(automationId, operation),
      describeRefusal: (target) => {
        const canDispatch = refusal.canDispatchTo(
          { repo: Boolean(this.availableLauncher()), bot: Boolean(this.opts.botDispatcher) },
          target
        )
        return refusal.describeScheduledTickRefusal(this.store, { target, canDispatch })
      },
      resolveTarget: (automation) => this.resolveTarget(automation),
      dispatch: (automation, run, target) =>
        this.requestDispatch(automation, run, target, generation, signalCurrent),
      launch: (automation, run, target, afterCreate) =>
        this.launchInLane(automation, run, target, generation, afterCreate),
      once: this.once
    }
  }

  private resolveTarget(automation: Automation): AutomationRunTargetResult {
    return resolveAutomationRunTarget(this.store, automation, {
      allowRemoteHostScheduling: this.allowRemoteHostScheduling
    })
  }

  /** The terminal launcher, while a window graph can hold run terminals. */
  private availableLauncher(): Launch.AutomationLauncher | null {
    return this.opts.terminalLauncher?.available() ? this.opts.terminalLauncher.launch : null
  }

  /** Serialize dispatch and retention per automation until launch, without holding the lane during agent work. */
  runInAutomationLane<T>(automationId: string, operation: () => Promise<T>): Promise<T> {
    return runKeyedSerializedOperation(this.automationLanes, automationId, operation)
  }

  private requestDispatch(
    automation: Automation,
    run: AutomationRun,
    target: AutomationRunTargetResult,
    generation: number,
    signalCurrent?: () => boolean
  ): Promise<AutomationRun> {
    return this.runInAutomationLane(automation.id, async () => {
      const { requestAutomationDispatch } = await import('./dispatch/automation-dispatch-request')
      return requestAutomationDispatch(
        {
          store: this.store,
          isBackgroundSuspended: this.opts.isBackgroundSuspended,
          signalCurrent,
          runs: this.runs,
          isActive: () =>
            !lifecycle.sealed && !this.stopped && generation === this.dispatchGeneration,
          launcher: () => this.availableLauncher(),
          botDispatcher: this.opts.botDispatcher ?? null,
          chatDispatcher:
            this.allowRemoteHostScheduling || this.availableLauncher()
              ? (this.opts.chatDispatcher ?? null)
              : null,
          resolveTarget: (current) => this.resolveTarget(current),
          ...(this.opts.onRunRefused ? { onRunRefused: this.opts.onRunRefused } : {}),
          onLaunchTimedOut: () => this.opts.onRunNotLaunched?.(automation),
          runPrecheck: () => this.runPrecheck(automation.id, run.id),
          markDispatchResult: (result) => this.markDispatchResult(result),
          watchRun: (dispatched) => this.completionWatcher?.watch(dispatched)
        },
        automation,
        run,
        target
      )
    })
  }
}
