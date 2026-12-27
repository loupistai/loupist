import { automationSystemSettled } from '../automations/dispatch/automation-wake-settle'
import { startAutomationTicks, tickListeners } from '../automations/tick-listeners'
import type { AutomationService } from '../automations/automation-service'
import { loadBotSubsystems } from '../runtime/construction/bot-subsystems-slot'

/** What startup, quit and the automation IPC hold of the scheduler. */
export type AutomationServiceHandle = Pick<
  AutomationService,
  | 'start'
  | 'stop'
  | 'externalProbePriority'
  | 'addTickListener'
  | 'runNow'
  | 'publishAutomationsChanged'
> & { readonly wakeGate: Pick<AutomationService['wakeGate'], 'settled'> }

type ProbePriority = AutomationService['externalProbePriority']

/** The scheduler of a profile that had no automation or bot at startup; made with the bot subsystems. */
export class DeferredAutomationService implements AutomationServiceHandle {
  private service: AutomationService | null = null
  private priority: ProbePriority = null
  private running = false
  private stopped = false

  private readonly ticks = tickListeners()
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private tickSubscribers = 0
  readonly wakeGate = {
    settled: () => this.service?.wakeGate.settled() ?? automationSystemSettled()
  }

  constructor(readonly publishAutomationsChanged: AutomationService['publishAutomationsChanged']) {}

  async runNow(...args: Parameters<AutomationService['runNow']>) {
    if (!this.service && !this.stopped) {
      await this.load()
    }
    if (!this.service || this.stopped) {
      throw new Error('The automation scheduler is unavailable.')
    }
    return this.service.runNow(...args)
  }

  addTickListener(listener: () => void): () => void {
    const remove = this.ticks.add(listener)
    this.tickSubscribers++
    this.updateTickTimer()
    let subscribed = true
    return () => {
      if (subscribed) {
        subscribed = false
        remove()
        this.tickSubscribers--
        this.updateTickTimer()
      }
    }
  }

  // World maintenance shares the scheduler tick even in a profile with no bots or automations.
  private updateTickTimer(): void {
    if (!this.running || this.service || this.tickSubscribers === 0) {
      clearInterval(this.tickTimer ?? undefined)
      this.tickTimer = null
    } else if (!this.tickTimer) {
      this.tickTimer = startAutomationTicks(() => this.ticks.notify(null))
      this.tickTimer.unref()
    }
  }

  get externalProbePriority(): ProbePriority {
    return this.priority
  }

  // The IPC installs its probe lease whenever its group registers, before or after the service.
  set externalProbePriority(priority: ProbePriority) {
    this.priority = priority
    if (this.service) {
      this.service.externalProbePriority = priority
    }
  }

  /** Quit already stopped it: nothing new starts. */
  get isStopped(): boolean {
    return this.stopped
  }

  /** Runs and cancels wait for it; settles once the service, if any, is attached. */
  load(): Promise<unknown> {
    return loadBotSubsystems()
  }

  attach(service: AutomationService): void {
    this.service = service
    this.updateTickTimer()
    service.addTickListener(() => this.ticks.notify(null))
    if (this.priority) {
      service.externalProbePriority = this.priority
    }
    if (this.running) {
      service.start()
    }
  }

  start(): void {
    this.running = true
    this.stopped = false
    this.updateTickTimer()
    this.service?.start()
  }

  stop(): void {
    this.running = false
    this.stopped = true
    this.updateTickTimer()
    this.service?.stop()
  }
}
