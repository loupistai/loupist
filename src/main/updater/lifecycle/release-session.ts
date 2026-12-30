import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import type {
  LifecycleFailure,
  LoupistUpdateMode,
  LoupistUpdateState
} from '../../../shared/loupist/updates'
import { ReleaseChecks } from './release-checks'
import { HOUR_MS } from './release-check-policy'
import {
  runSessionDownload,
  runSessionRestart,
  type SessionActionContext
} from './release-session-actions'

const isMode = (value: unknown): value is LoupistUpdateMode =>
  value === 'manual' || value === 'notify' || value === 'auto-download'

const HARD_SAFETY_BLOCKERS = new Set<LifecycleFailure>([
  'order-review',
  'order-submit',
  'draft-commit',
  'mcp-review'
])

export type ArmedInstallResult =
  | 'committed'
  | 'fallback-quit'
  | { kind: 'hard-blocked'; code: LifecycleFailure }

export class ReleaseSession extends ReleaseChecks {
  private answer?: (approved: boolean) => void
  private downloadAbort?: AbortController

  private actionContext(): SessionActionContext {
    return {
      options: this.options,
      diagnostic: this.diagnostic,
      getState: () => this.state,
      setState: (state) => {
        this.state = state
      },
      getPending: () => this.pending,
      getDownloaded: () => this.downloaded,
      setDownloaded: (artifact) => {
        this.downloaded = artifact
      },
      clearArmed: () => {
        this.armedInstallOnQuit = null
      },
      bumpRevision: () => {
        this.sessionRevision++
      },
      setStatus: (status, dismissed, failure, extra) => this.set(status, dismissed, failure, extra),
      abortActiveCheck: () => this.abortActiveCheck(),
      checkNow: (channel) => this.checkNow(channel),
      reconcileIfUncertain: () => this.reconcileIfUncertain(),
      nextDownloadGeneration: () => ++this.downloadGeneration,
      getDownloadGeneration: () => this.downloadGeneration,
      setDownloadAbort: (controller) => {
        this.downloadAbort = controller
      },
      setAnswer: (answer) => {
        this.answer = answer
      }
    }
  }

  override stop(): void {
    this.answer?.(false)
    this.downloadAbort?.abort()
    super.stop()
  }

  hasArmedInstallOnQuit(): boolean {
    const armed = this.armedInstallOnQuit
    return (
      this.state.channel === 'mac' &&
      this.state.canInstall === true &&
      this.state.status === 'ready' &&
      armed !== null &&
      this.downloaded !== null &&
      this.pending?.version === armed.version &&
      this.pending.mac?.sha256 === armed.digest &&
      this.downloaded.version === armed.version &&
      this.downloaded.digest === armed.digest
    )
  }

  async runArmedInstallOnQuit(): Promise<ArmedInstallResult> {
    if (!this.hasArmedInstallOnQuit()) {
      return 'fallback-quit'
    }
    const next = await runSessionRestart(this.actionContext(), true)
    if (next.status === 'restarting') {
      return 'committed'
    }
    if (next.failure && HARD_SAFETY_BLOCKERS.has(next.failure)) {
      return { kind: 'hard-blocked', code: next.failure }
    }
    return 'fallback-quit'
  }

  protected override onAutoDownloadAvailable(): void {
    if (this.pending?.version && this.state.status === 'available' && this.state.canInstall) {
      void runSessionDownload(this.actionContext(), this.pending.version)
    }
  }

  async command(...args: unknown[]): Promise<LoupistUpdateState> {
    try {
      return await this.execute(args)
    } catch (error) {
      this.options.trace('preferences')
      throw new LifecycleError('preferences', error)
    }
  }

  private async executeStore(action: unknown, argsLength: number): Promise<LoupistUpdateState> {
    if (!this.options.store || argsLength !== 1) {
      return this.state
    }
    const { status } = this.state
    if (action === 'check') {
      return this.checkStore(true)
    }
    if (action === 'show' && this.state.dismissed) {
      await this.options.preferences?.save({ storeSnooze: undefined })
      this.storeSnooze = undefined
      clearTimeout(this.reminder)
      return this.state.channel === 'store'
        ? this.set(this.state.status, false, this.state.failure)
        : this.state
    }
    if (action === 'dismiss' && status === 'available') {
      const storeSnooze = { until: Date.now() + 24 * HOUR_MS }
      await this.options.preferences?.save({ storeSnooze })
      this.storeSnooze = storeSnooze
      this.remindLater()
      return this.state.channel === 'store' && this.state.status === 'available'
        ? this.set(this.state.status, true, this.state.failure)
        : this.state
    }
    if (action === 'open-store') {
      try {
        await this.options.store.open()
        if (this.state.failure === 'store-open') {
          return this.set(status === 'error' ? 'idle' : status)
        }
      } catch {
        return this.set(status, false, 'store-open')
      }
    }
    return this.state
  }

  private async execute(args: unknown[]): Promise<LoupistUpdateState> {
    const [action, arg] = args
    if (action === 'confirm' || action === 'cancel') {
      if (args.length === 2 && this.state.review && arg === this.state.review.token) {
        this.answer?.(action === 'confirm')
        return this.state
      }
      if (action === 'cancel' && this.state.status === 'downloading') {
        return this.cancelActiveDownload()
      }
      return this.state
    }
    if (action === 'cancel-download') {
      return this.cancelActiveDownload()
    }
    const { channel, status } = this.state
    if (channel === 'store') {
      return this.executeStore(action, args.length)
    }
    const source = this.options.source
    if (!source || (channel !== 'mac' && channel !== 'nsis')) {
      return this.state
    }
    if ((action === 'view' || action === 'download-manual') && args.length <= 2) {
      const target =
        typeof arg === 'string' && this.pending?.version === arg ? arg : this.pending?.version
      await (action === 'download-manual' && source.openManualDownload
        ? source.openManualDownload(target)
        : source.open(target))
      return this.state
    }
    if (action === 'set-mode' && args.length === 2 && isMode(arg)) {
      return this.setMode(arg)
    }
    if ((action === 'enable' || action === 'disable') && args.length === 1) {
      return this.setAutomatic(action === 'enable')
    }
    if (action === 'check' && args.length === 1) {
      return this.checkNow(channel)
    }
    if (
      action === 'dismiss' &&
      args.length <= 2 &&
      this.state.failure !== 'signature' &&
      status !== 'uncertain'
    ) {
      const target = typeof arg === 'string' ? arg : this.pending?.version
      if (target && this.pending?.version === target) {
        const snooze = { version: target, until: Date.now() + 24 * HOUR_MS }
        await this.options.preferences?.save({ snooze })
        this.snooze = snooze
        this.remindLater()
      }
      const latest = this.state
      if (
        latest.failure === 'signature' ||
        latest.status === 'uncertain' ||
        latest.status === 'restarting' ||
        (target && this.pending?.version !== target)
      ) {
        return latest
      }
      return this.set(latest.status, true, latest.failure)
    }
    if (
      args.length !== 2 ||
      !this.pending ||
      arg !== this.pending.version ||
      (status !== 'available' && status !== 'ready')
    ) {
      return this.state
    }
    if (action === 'show' && this.state.dismissed) {
      await this.options.preferences?.save({ snooze: undefined })
      this.snooze = undefined
      clearTimeout(this.reminder)
      const latest = this.state
      return this.pending?.version === arg &&
        (latest.status === 'available' || latest.status === 'ready')
        ? this.set(latest.status, false, latest.failure)
        : latest
    }
    if (
      action === 'install-on-quit' &&
      channel === 'mac' &&
      status === 'ready' &&
      this.state.canInstall &&
      this.downloaded &&
      this.pending.mac?.sha256 &&
      this.downloaded.version === this.pending.version &&
      this.downloaded.digest === this.pending.mac.sha256
    ) {
      this.armedInstallOnQuit = { version: this.pending.version, digest: this.pending.mac.sha256 }
      return this.set('ready', this.state.dismissed)
    }
    if (action === 'cancel-install-on-quit') {
      this.armedInstallOnQuit = null
      return this.set(status, this.state.dismissed)
    }
    if (action === 'download') {
      return runSessionDownload(this.actionContext(), arg)
    }
    if (
      action === 'restart' &&
      channel === 'mac' &&
      this.pending.mac &&
      this.options.restart &&
      status === 'ready' &&
      this.downloaded
    ) {
      return runSessionRestart(this.actionContext(), false)
    }
    return this.state
  }

  private cancelActiveDownload(): LoupistUpdateState {
    if (this.state.status !== 'downloading') {
      return this.state
    }
    this.downloadGeneration++
    this.downloadAbort?.abort()
    this.downloadAbort = undefined
    return this.set('available')
  }
}
