import { hasSignalTrigger, isHostLocalEventSource } from '../../../shared/automation-event-triggers'
import { AutomationDispatchCancelledError } from '../dispatch/automation-dispatch-cancelled-error'
import type { Store } from '../../persistence/loading-store/store'
import type { AutomationTriggerRunContext } from '../automation-trigger-runs'
import { captureLegacyRunTarget } from '../ownership/run-target-resolution'
import type { Automation } from '../../../shared/automations/automation-definition'
import {
  type AutomationRequest,
  type AutomationRun,
  type AutomationRunStarter,
  isFinalAutomationRunStatus
} from '../../../shared/automations/history/automation-run'
import {
  acceptsWorkspaceSignal,
  canWakeFromSignal
} from '../../../shared/automations/workspace-signal'
import type { AutomationServiceOptions } from '../automation-service-options'
import { missedBeyondGrace } from '../dispatch/dispatch-refusal'
import { definitionHash, requestKey } from './run-identity'

type HostMode = Pick<AutomationServiceOptions, 'isBackgroundSuspended'>

export function mayRunHere(automation: Automation, host: HostMode): boolean {
  return (
    !host.isBackgroundSuspended?.() ||
    (automation.enabled &&
      automation.runInBackground === true &&
      !automation.bot &&
      !automation.once &&
      automation.executionTargetType === 'local' &&
      automation.schedulerOwner === 'local_host_service')
  )
}

export function hasUnsettledRun(runs: readonly AutomationRun[]) {
  return runs.some(
    (run) => !isFinalAutomationRunStatus(run.status) || (run.unconfirmed && !run.reviewedAt)
  )
}

export function previousRequest(
  automation: Automation,
  runs: readonly AutomationRun[],
  input: AutomationRequest
) {
  const key = requestKey(input)
  if (!key) {
    return undefined
  }
  const receipt = automation.requestReceipts?.find((r) => r.key === key)
  const result = runs.find((r) => (receipt ? r.id === receipt.runId : requestKey(r) === key))
  if (receipt && !result) {
    throw new Error('This request was already recorded. Its history has expired.')
  }
  return result
}

export function admitRunNow(
  automation: Automation,
  runs: readonly AutomationRun[],
  input: AutomationRequest,
  now: number,
  host: HostMode
) {
  if (hasSignalTrigger(automation)) {
    throw new Error('Only a new Loupist signal can start this bot automation.')
  }
  if (!mayRunHere(automation, host)) {
    throw new Error('Open Loupist to run this automation.')
  }
  if (
    input.signalId &&
    (!automation.workspaceId ||
      !acceptsWorkspaceSignal(automation, automation.workspaceId) ||
      !canWakeFromSignal(runs, now))
  ) {
    throw new Error('This chart signal cannot start the automation now.')
  }
  if (automation.overlap === 'latest' && hasUnsettledRun(runs)) {
    throw new Error('Wait for the previous run to finish.')
  }
  if (!input.retryOfRunId) {
    return undefined
  }
  const source = runs.find((r) => r.id === input.retryOfRunId)
  if (
    !source ||
    !source.definitionHash ||
    source.definitionHash !== definitionHash(automation) ||
    !automation.enabled ||
    automation.once
  ) {
    throw new Error(
      'The original settings are unavailable or changed. Review the automation before starting a new run.'
    )
  }
  if (
    source.signalId ||
    source.unconfirmed ||
    source.launchedAt != null ||
    source.dispatchedAt != null ||
    (source.occurrenceCount ?? 1) > 1 ||
    !(
      source.status === 'skipped_unavailable' ||
      source.status === 'skipped_needs_interactive_auth' ||
      (source.status === 'dispatch_failed' && source.notStarted)
    )
  ) {
    throw new Error('Only a confirmed failure before launch can be retried.')
  }
  if (
    (source.trigger === 'event' && !source.event) ||
    (source.event && !automation.on?.some((t) => t.id === source.event?.triggerId))
  ) {
    throw new Error('The original event is unavailable.')
  }
  const scheduledFor = source.originalScheduledFor ?? source.scheduledFor
  if (missedBeyondGrace({ automation, scheduledFor, now, wakeGateDelayMs: 0 })) {
    throw new Error('The window for retrying this run has closed.')
  }
  return source
}

/** Run now on an event automation replays its latest event, so it does what the next event would. */
export function latestAutomationEvent(
  store: Pick<Store, 'listAutomationRuns'>,
  automation: Automation
): AutomationRun['event'] {
  if (!automation.on) {
    return undefined
  }
  // A run's event is the latest one folded into it, so pick by when events happened.
  return store
    .listAutomationRuns(automation.id)
    .map((run) => run.event)
    .reduce<AutomationRun['event']>(
      (latest, event) =>
        event && (!latest || event.occurredAt > latest.occurredAt) ? event : latest,
      undefined
    )
}

export async function admitImmediate(
  store: Store,
  ctx: AutomationTriggerRunContext,
  allowRemoteHostScheduling: boolean,
  request: {
    automationId: string
    trigger: 'manual' | 'event'
    origin: AutomationRequest
    startedBy?: AutomationRunStarter
  }
): Promise<AutomationRun> {
  const { automationId, trigger, origin, startedBy } = request
  const listed = store.listAutomations().find((entry) => entry.id === automationId)
  if (!listed) {
    throw new Error('Automation not found.')
  }
  const automation = captureLegacyRunTarget(store, listed, allowRemoteHostScheduling)
  const target = ctx.resolveTarget(automation)
  const runs = store.listAutomationRuns(automation.id)
  const previous = previousRequest(automation, runs, origin)
  if (previous) {
    await store.flushPendingOrThrowAsync({
      drainToStableGeneration: false,
      trackedOnly: true
    })
    return previous
  }
  const now = Date.now()
  const retry = admitRunNow(automation, runs, origin, now, ctx)
  const event = retry ? retry.event : latestAutomationEvent(store, automation)
  if (isHostLocalEventSource(event?.source)) {
    throw new Error('A Loupist signal cannot be replayed.')
  }
  const run = await ctx.runs.createRun(
    automation,
    now,
    trigger,
    event,
    undefined,
    startedBy,
    retry
      ? {
          ...origin,
          attempt: (retry.attempt ?? 1) + 1,
          originalScheduledFor: retry.originalScheduledFor ?? retry.scheduledFor
        }
      : origin
  )
  // The pending row acknowledges the request. Execution follows earlier launches in its lane.
  ctx.launch(automation, run, target)
  return run
}

export function isLatestDue(store: Store, id: string) {
  const a = store.listAutomations().find((entry) => entry.id === id)
  return a?.enabled && a.overlap === 'latest' && a.nextRunAt <= Date.now()
}

export function failedLaunch(store: Store, run: AutomationRun, error: unknown) {
  const current = store.listAutomationRuns(run.automationId).find((r) => r.id === run.id)
  if (
    (current?.status === 'pending' || current?.status === 'dispatching') &&
    !(error instanceof AutomationDispatchCancelledError)
  ) {
    return {
      runId: run.id,
      status: 'dispatch_failed' as const,
      error: error instanceof Error ? error.message : String(error)
    }
  }
  return undefined
}
