import type { DownloadedUpdate } from '../mac-install/consent-staging'
import type { LifecycleFailure, LoupistUpdateState } from '../../../shared/loupist/updates'
import type { Release, ReleaseSnapshot } from '../../loupist/updates/release'
import type { Snooze } from '../../loupist/updates/preferences'
import type { ReleaseSessionOptions } from './release-source'
const hour = 60 * 60_000
export abstract class ReleaseChecks {
  protected state: LoupistUpdateState
  protected pending: Release | null = null
  private latest?: ReleaseSnapshot
  protected snooze?: Snooze
  protected reminder?: NodeJS.Timeout
  protected downloaded: DownloadedUpdate | null = null
  protected downloadGeneration = 0
  private checkGeneration = 0
  private checking: Promise<LoupistUpdateState> | null = null
  private nextCheck = 0
  private timer?: NodeJS.Timeout
  private request?: AbortController
  private manual = false
  constructor(protected readonly options: ReleaseSessionOptions) {
    this.state = {
      channel: options.channel,
      status: options.initialStatus ?? 'idle',
      currentVersion: options.current,
      canCheck: options.channel === 'store' ? !!options.store : options.channel !== 'disabled',
      canInstall: options.channel === 'mac' && !!options.source?.download && !!options.restart,
      failure: options.failure
    }
    if (options.channel === 'store' && options.store) {
      this.schedule()
    } else if (options.preferences && (options.channel === 'mac' || options.channel === 'nsis')) {
      this.nextCheck = options.preferences.retryAt
      this.snooze = options.preferences.snooze
      this.state.automatic = options.preferences.automatic
      this.schedule()
    }
  }

  protected abortActiveCheck(): void {
    this.checkGeneration++
    this.request?.abort()
    this.request = undefined
  }

  stop(): void {
    clearTimeout(this.timer)
    clearTimeout(this.reminder)
    this.request?.abort()
  }

  private schedule(delay = 30_000): void {
    clearTimeout(this.timer)
    const store = this.state.channel === 'store'
    if (!store && !this.state.automatic) {
      return
    }
    this.timer = setTimeout(
      () => {
        this.schedule((store ? 6 : 4) * hour)
        void this.checkAutomatically()
      },
      Math.max(delay, Math.min(4 * hour, this.nextCheck - Date.now()))
    )
    this.timer.unref()
  }

  async checkAutomatically(): Promise<void> {
    const { channel, automatic, status } = this.state
    if (channel === 'store') {
      await this.checkStore(false)
      return
    }
    if (
      !automatic ||
      (channel !== 'nsis' && channel !== 'mac') ||
      this.checking ||
      status === 'downloading' ||
      status === 'ready' ||
      status === 'uncertain' ||
      status === 'restarting' ||
      Date.now() < this.nextCheck
    ) {
      return
    }
    this.checking = this.check(channel, false)
    await this.checking
  }

  snapshot(): LoupistUpdateState {
    return this.state
  }

  protected remindLater(): void {
    clearTimeout(this.reminder)
    if (!this.snooze || this.pending?.version !== this.snooze.version) {
      return
    }
    this.reminder = setTimeout(
      () => {
        if (this.state.dismissed && this.pending?.version === this.snooze?.version) {
          this.set(this.state.status)
        }
      },
      Math.min(24 * hour, this.snooze.until - Date.now())
    )
    this.reminder.unref()
  }

  protected set(
    status: LoupistUpdateState['status'],
    dismissed = false,
    failure?: LifecycleFailure
  ): LoupistUpdateState {
    const version = this.pending?.version
    this.options.trace(failure ?? status)
    this.state = { ...this.state, status, version, dismissed, failure, progress: undefined }
    this.options.publish(this.state)
    return this.state
  }

  protected async checkStore(manual: boolean): Promise<LoupistUpdateState> {
    const store = this.options.store
    if (!store) {
      return this.state
    }
    const hadOffer = this.state.status === 'available'
    if (manual) {
      this.manual = true
      if (this.state.status !== 'checking') {
        this.set('checking')
      }
    }
    if (this.checking) {
      return this.checking
    }
    this.manual = manual
    const request = new AbortController()
    this.request = request
    this.checking = store
      .check(request.signal)
      .then(
        (available) =>
          request.signal.aborted
            ? this.state
            : this.set(
                available ? 'available' : 'current',
                available && !this.manual && this.state.dismissed
              ),
        () =>
          this.manual && !request.signal.aborted
            ? this.set(hadOffer ? 'available' : 'error', false, 'store-check')
            : this.state
      )
      .finally(() => {
        this.checking = null
        this.request = undefined
      })
    return this.checking
  }

  private async check(channel: 'nsis' | 'mac', manual: boolean): Promise<LoupistUpdateState> {
    const source = this.options.source
    if (!source) {
      return this.state
    }
    const generation = ++this.checkGeneration
    this.manual = manual
    const request = new AbortController()
    this.request = request
    if (manual) {
      this.set('checking')
    }
    this.nextCheck = 0
    try {
      const snapshot = await source.check(
        this.options.current,
        channel,
        async (time) => {
          this.nextCheck = time
          await this.options.preferences
            ?.save({ retryAt: time })
            .catch(() => this.options.trace('preferences'))
        },
        request.signal,
        this.latest
      )
      if (generation !== this.checkGeneration || request.signal.aborted) {
        return this.state
      }
      this.latest = snapshot
      this.nextCheck = Math.max(this.nextCheck, Date.now() + 60_000)
      const { release } = this.latest
      // Never mutate pending release metadata while a download, restart, or uncertain install owns it.
      if (
        this.state.status === 'downloading' ||
        this.state.status === 'restarting' ||
        this.state.status === 'uncertain' ||
        (!this.manual &&
          ((this.pending && release?.version === this.pending.version) || this.downloaded))
      ) {
        return this.state
      }

      if (this.downloaded && this.downloaded.version !== release?.version) {
        this.downloaded.dispose?.()
        this.downloaded = null
      }
      this.pending = release
      const dismissed =
        !this.manual &&
        this.snooze &&
        this.snooze.version === release?.version &&
        this.snooze.until > Date.now()
      if (dismissed) {
        this.remindLater()
      }
      return this.set(this.pending ? 'available' : 'current', dismissed)
    } catch {
      if (generation !== this.checkGeneration || request.signal.aborted) {
        return this.state
      }
      this.options.trace('check')
      if (this.manual && this.pending) {
        return this.set('available', false, 'check')
      }
      return this.manual ? this.set('error', false, 'check') : this.state
    } finally {
      if (generation === this.checkGeneration) {
        this.checking = null
        this.request = undefined
      }
    }
  }

  protected async setAutomatic(automatic: boolean) {
    if (this.options.preferences && automatic !== this.state.automatic) {
      await this.options.preferences.save({ automatic })
      this.state = { ...this.state, automatic }
      if (!automatic && !this.manual) {
        this.request?.abort()
      }
      this.schedule()
      this.options.publish(this.state)
    }
    return this.state
  }

  protected async checkNow(channel: 'mac' | 'nsis') {
    const { status } = this.state
    if (status === 'ready' || (status === 'available' && Date.now() < this.nextCheck)) {
      return this.set(status)
    }
    if (this.checking) {
      this.manual = true
      if (status !== 'downloading' && status !== 'restarting' && status !== 'uncertain') {
        this.set('checking')
      }
      return this.checking
    }
    if (status === 'uncertain' || status === 'restarting' || status === 'downloading') {
      return this.state
    }
    if (Date.now() < this.nextCheck) {
      return status === 'idle' ? this.set('error', false, 'check') : this.state
    }
    this.checking = this.check(channel, true)
    return this.checking
  }
}
