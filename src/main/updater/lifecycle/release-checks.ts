import type { DownloadedUpdate } from '../mac-install/consent-staging'
import type {
  LifecycleFailure,
  LoupistUpdateMode,
  LoupistUpdateState
} from '../../../shared/loupist/updates'
import type { RedactedUpdateDiagnosticSummary } from '../../../shared/loupist/update-details'
import type { Release, ReleaseSnapshot } from '../../loupist/updates/release'
import type { Snooze, StoreSnooze } from '../../loupist/updates/preferences'
import type { ReleaseSessionOptions } from './release-source'
import {
  buildDiagnosticSummary,
  canCheckAutomatically,
  HOUR_MS,
  initializeCheckSession,
  normalizeModeForChannel,
  type DiagnosticRecord
} from './release-check-policy'
import {
  applyCachedDownloadHydration,
  buildNextReleaseState,
  runReleaseCheckRequest,
  type CheckRunnerContext
} from './release-check-runner'
import {
  applyModeUpdate,
  coalesceUncertainReconcile,
  runStoreCheckIfReady,
  startReminderTimer,
  startTimerIfNeeded,
  type ActiveUncertainReconcile
} from './release-check-schedule'

export abstract class ReleaseChecks {
  protected state: LoupistUpdateState
  protected pending: Release | null = null
  private latest?: ReleaseSnapshot
  protected snooze?: Snooze
  protected storeSnooze?: StoreSnooze
  protected reminder?: NodeJS.Timeout
  protected downloaded: DownloadedUpdate | null = null
  protected downloadGeneration = 0
  protected sessionRevision = 0
  protected armedInstallOnQuit: { version: string; digest: string } | null = null
  protected diagnostic: DiagnosticRecord = { attempt: 0 }
  private checkGeneration = 0
  private reconciling: ActiveUncertainReconcile | null = null
  private checking: Promise<LoupistUpdateState> | null = null
  private localCooldownUntil = 0
  private rateLimitedUntil = 0
  private transientFailureCount = 0
  private timer?: NodeJS.Timeout
  private request?: AbortController
  private manual = false

  private readonly runnerCtx: CheckRunnerContext
  constructor(protected readonly options: ReleaseSessionOptions) {
    const init = initializeCheckSession(options)
    this.state = init.state
    this.diagnostic = init.diagnostic
    this.rateLimitedUntil = init.rateLimitedUntil
    this.snooze = init.snooze
    this.storeSnooze = init.storeSnooze
    this.runnerCtx = {
      options,
      diagnostic: this.diagnostic,
      getState: () => this.state,
      getPending: () => this.pending,
      setPending: (r) => (this.pending = r),
      getLatest: () => this.latest,
      setLatest: (s) => (this.latest = s),
      getDownloaded: () => this.downloaded,
      clearDownloaded: this.clearDownloaded,
      clearArmed: () => (this.armedInstallOnQuit = null),
      getRevision: () => this.sessionRevision,
      bumpRevision: () => {
        this.sessionRevision++
      },
      isManual: () => this.manual,
      isSnoozed: (v) =>
        Boolean(this.snooze?.version === v && (this.snooze?.until ?? 0) > Date.now()),
      remindLater: () => this.remindLater(),
      setRateLimitedUntil: (u) => (this.rateLimitedUntil = u),
      getRateLimitedUntil: () => this.rateLimitedUntil,
      setLocalCooldownUntil: (u) => (this.localCooldownUntil = u),
      incrementFailures: () => ++this.transientFailureCount,
      resetFailures: () => (this.transientFailureCount = 0),
      schedule: (d) => this.schedule(d),
      setStatus: (s, d, f, e) => this.set(s, d, f, e),
      onAutoDownloadAvailable: () => this.onAutoDownloadAvailable()
    }
    if (init.shouldSchedule) {
      this.schedule()
    }
  }

  private clearDownloaded = (): void => {
    this.sessionRevision++
    this.downloaded?.dispose?.()
    this.downloaded = null
    this.armedInstallOnQuit = null
    void this.options.source?.clearCachedMacUpdate?.().catch(() => undefined)
  }

  getRevision(): number {
    return this.sessionRevision
  }

  reconcileIfUncertain(): Promise<LoupistUpdateState> {
    return coalesceUncertainReconcile({
      getLatest: () => this.state,
      reconcile: this.options.reconcile,
      getRevision: () => this.sessionRevision,
      getActive: () => this.reconciling,
      setActive: (next) => (this.reconciling = next),
      setStatus: (s, d, f) => this.set(s, d, f)
    })
  }

  protected onAutoDownloadAvailable(): void {}
  protected abortActiveCheck(): void {
    this.checkGeneration++
    this.request?.abort()
    this.request = undefined
    this.checking = null
  }
  stop(): void {
    clearTimeout(this.timer)
    clearTimeout(this.reminder)
    this.abortActiveCheck()
  }
  snapshot(): LoupistUpdateState {
    return this.state
  }
  getDiagnosticSummary(): RedactedUpdateDiagnosticSummary {
    return buildDiagnosticSummary(this.state, this.diagnostic, this.rateLimitedUntil)
  }

  private schedule(delay = 30_000): void {
    clearTimeout(this.timer)
    this.timer = startTimerIfNeeded(
      this.state,
      delay,
      this.rateLimitedUntil,
      this.transientFailureCount,
      (d) => this.schedule(d),
      () => this.checkAutomatically(),
      HOUR_MS
    )
  }

  async checkAutomatically(): Promise<void> {
    if (this.state.status === 'uncertain') {
      await this.reconcileIfUncertain()
      return
    }
    if (this.state.channel === 'store') {
      await this.checkStore(false)
      return
    }
    if (
      !canCheckAutomatically(
        this.state,
        !!this.checking,
        this.rateLimitedUntil,
        this.localCooldownUntil
      )
    ) {
      return
    }
    const channel = this.state.channel
    if (channel !== 'mac' && channel !== 'nsis') {
      return
    }
    this.checking = this.check(channel, false)
    await this.checking
  }

  protected remindLater(): void {
    clearTimeout(this.reminder)
    const isStore = this.state.channel === 'store'
    const until = isStore ? this.storeSnooze?.until : this.snooze?.until
    const matches = isStore || this.pending?.version === this.snooze?.version
    this.reminder = startReminderTimer(
      until,
      matches,
      () => {
        if (this.state.dismissed && (isStore || this.pending?.version === this.snooze?.version)) {
          this.set(this.state.status)
        }
      },
      HOUR_MS
    )
  }

  protected set(
    status: LoupistUpdateState['status'],
    dismissed = false,
    failure?: LifecycleFailure,
    extra?: Partial<LoupistUpdateState>
  ): LoupistUpdateState {
    this.state = buildNextReleaseState({
      state: this.state,
      pending: this.pending,
      downloaded: this.downloaded,
      clearDownloaded: this.clearDownloaded,
      armed: this.armedInstallOnQuit,
      rateLimitedUntil: this.rateLimitedUntil,
      diagnostic: this.diagnostic,
      status,
      dismissed,
      failure,
      extra,
      trace: this.options.trace
    })
    this.options.publish(this.state)
    return this.state
  }

  protected checkStore(manual: boolean): Promise<LoupistUpdateState> {
    const next = runStoreCheckIfReady({
      check: this.options.store?.check,
      manual,
      checking: this.checking,
      state: this.state,
      diagnostic: this.diagnostic,
      isManual: () => this.manual,
      setManual: (value) => (this.manual = value),
      isSnoozed: () => Boolean(this.storeSnooze && this.storeSnooze.until > Date.now()),
      remindLater: () => this.remindLater(),
      getState: () => this.state,
      setStatus: (s, d, f, e) => this.set(s, d, f, e),
      setRequest: (req) => (this.request = req),
      onDone: () => this.clearActiveRequest()
    })
    return next ? (this.checking = next) : Promise.resolve(this.state)
  }

  private clearActiveRequest(): void {
    this.checking = null
    this.request = undefined
  }

  private check(channel: 'nsis' | 'mac', manual: boolean): Promise<LoupistUpdateState> {
    const generation = ++this.checkGeneration
    this.manual = manual
    const request = new AbortController()
    this.request = request
    return runReleaseCheckRequest({
      ctx: this.runnerCtx,
      channel,
      manual,
      signal: request.signal,
      isCurrent: () => generation === this.checkGeneration,
      onDone: () => this.clearActiveRequest()
    })
  }

  private setModeState = (next: LoupistUpdateState) => {
    this.state = next
  }
  protected setMode(requested: LoupistUpdateMode): Promise<LoupistUpdateState> {
    return applyModeUpdate({
      getState: () => this.state,
      requested,
      normalize: (m) => normalizeModeForChannel(this.state.channel, !!this.state.canInstall, m),
      preferences: this.options.preferences,
      isManual: () => this.manual,
      setState: this.setModeState,
      abortActiveCheck: () => this.abortActiveCheck(),
      schedule: () => this.schedule(),
      publish: (s) => this.options.publish(s),
      onAutoDownloadAvailable: () => this.onAutoDownloadAvailable()
    })
  }

  protected setAutomatic = (automatic: boolean) => this.setMode(automatic ? 'notify' : 'manual')

  protected async checkNow(channel: 'mac' | 'nsis'): Promise<LoupistUpdateState> {
    if (this.state.status === 'uncertain') {
      await this.reconcileIfUncertain()
    }
    const { status, dismissed } = this.state
    if (status === 'uncertain' || status === 'restarting' || status === 'downloading') {
      return this.state
    }
    if (Date.now() < this.rateLimitedUntil) {
      this.diagnostic.stage = 'check'
      this.diagnostic.reason = 'rate-limited'
      return this.set(
        status === 'idle' || status === 'current' ? 'error' : status,
        dismissed,
        'check'
      )
    }
    if (this.checking) {
      this.manual = true
      if (status !== 'ready') {
        this.set('checking', dismissed)
      }
      return this.checking
    }
    this.checking = this.check(channel, true)
    return this.checking
  }

  hydrateCachedDownload(release: Release, downloaded: DownloadedUpdate, rev?: number): boolean {
    return applyCachedDownloadHydration(
      this.runnerCtx,
      release,
      downloaded,
      (a) => (this.downloaded = a),
      rev
    )
  }
}
