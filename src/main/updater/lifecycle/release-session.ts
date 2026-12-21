import { randomUUID } from 'node:crypto'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import type { DownloadedUpdate } from '../mac-install/consent-staging'
import type {
  InterruptItem,
  LifecycleFailure,
  LoupistUpdateState
} from '../../../shared/loupist/updates'
import type { Release, ReleaseSnapshot } from '../../loupist/updates/release'
import type { Snooze } from '../../loupist/updates/preferences'
import type { ReleaseSessionOptions } from './release-source'
const hour = 60 * 60_000
export class ReleaseSession {
  private state: LoupistUpdateState
  private pending: Release | null = null
  private latest?: ReleaseSnapshot
  private snooze?: Snooze
  private reminder?: NodeJS.Timeout
  private answer?: (approved: boolean) => void
  private downloaded: DownloadedUpdate | null = null
  private checking: Promise<LoupistUpdateState> | null = null
  private nextCheck = 0
  private timer?: NodeJS.Timeout
  private request?: AbortController
  private manual = false
  constructor(private readonly options: ReleaseSessionOptions) {
    this.state = {
      channel: options.channel,
      status: 'idle',
      canInstall: options.channel === 'mac' && !!options.source.download && !!options.restart,
      failure: options.failure
    }
    if (options.preferences && (options.channel === 'mac' || options.channel === 'nsis')) {
      this.nextCheck = options.preferences.retryAt
      this.snooze = options.preferences.snooze
      this.state.automatic = options.preferences.automatic
      this.schedule()
    }
  }

  stop(): void {
    this.answer?.(false)
    clearTimeout(this.timer)
    clearTimeout(this.reminder)
    this.request?.abort()
  }

  private schedule(delay = 30_000): void {
    clearTimeout(this.timer)
    if (!this.state.automatic) {
      return
    }
    this.timer = setTimeout(
      () => {
        this.schedule(4 * hour)
        void this.checkAutomatically()
      },
      Math.max(delay, Math.min(4 * hour, this.nextCheck - Date.now()))
    )
    this.timer.unref()
  }

  async checkAutomatically(): Promise<void> {
    const { channel, automatic, status } = this.state
    if (
      !automatic ||
      this.state.failure === 'interrupted' ||
      this.state.failure === 'handoff' ||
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

  private remindLater(): void {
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

  private async review(items: InterruptItem[]) {
    const answer = Promise.withResolvers<boolean>()
    this.answer = answer.resolve
    this.state = {
      ...this.state,
      review: { items: items.map((item) => ({ ...item, id: randomUUID() })), token: randomUUID() }
    }
    this.options.publish(this.state)
    const timer = setTimeout(() => answer.resolve(false), 5 * 60_000)
    let approved = false
    try {
      approved = await answer.promise
      return approved
    } finally {
      clearTimeout(timer)
      this.answer = undefined
      this.state = { ...this.state, review: undefined }
      if (approved) {
        this.options.publish(this.state)
      } else {
        this.set('ready')
      }
    }
  }

  private set(
    status: LoupistUpdateState['status'],
    dismissed = false,
    failure?: LifecycleFailure
  ): LoupistUpdateState {
    const version = this.pending?.version
    this.options.trace(failure ?? status)
    this.state = { ...this.state, status, version, dismissed, failure }
    this.options.publish(this.state)
    return this.state
  }

  private async check(channel: 'nsis' | 'mac', manual: boolean): Promise<LoupistUpdateState> {
    this.manual = manual
    this.request = new AbortController()
    if (manual) {
      this.set('checking')
    }
    this.nextCheck = Date.now() + 60_000
    try {
      this.latest = await this.options.source.check(
        this.options.current,
        channel,
        async (time) => {
          this.nextCheck = time
          await this.options.preferences
            ?.save({ retryAt: time })
            .catch(() => this.options.trace('preferences'))
        },
        this.request.signal,
        this.latest
      )
      const { release } = this.latest
      if (
        this.request.signal.aborted ||
        (!this.manual &&
          ((this.pending && release?.version === this.pending.version) ||
            this.downloaded ||
            this.state.status === 'downloading'))
      ) {
        return this.state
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
      this.options.trace('check')
      if (this.manual && this.pending) {
        this.set('available')
        return { ...this.state, status: 'error', failure: 'check' }
      }
      return this.manual ? this.set('error', false, 'check') : this.state
    } finally {
      this.checking = null
      this.request = undefined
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
  private async execute(args: unknown[]): Promise<LoupistUpdateState> {
    const [action, version] = args
    if (action === 'confirm' || action === 'cancel') {
      if (args.length === 2 && this.state.review && version === this.state.review.token) {
        this.answer?.(action === 'confirm')
      }
      return this.state
    }
    const { channel, status } = this.state
    if (channel !== 'mac' && channel !== 'nsis') {
      return this.state
    }
    if (
      (action === 'enable' || action === 'disable') &&
      args.length === 1 &&
      this.options.preferences
    ) {
      const automatic = action === 'enable'
      if (automatic !== this.state.automatic) {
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
    if (action === 'check' && args.length === 1) {
      if (status === 'ready' || (status === 'available' && Date.now() < this.nextCheck)) {
        return this.set(status)
      }
      if (this.checking) {
        this.manual = true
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
    if (
      args.length !== 2 ||
      !this.pending ||
      version !== this.pending.version ||
      (status !== 'available' && status !== 'ready')
    ) {
      return this.state
    }
    if (action === 'dismiss') {
      const snooze = { version, until: Date.now() + 24 * hour }

      await this.options.preferences?.save({ snooze })
      if (this.pending?.version !== version || this.state.status !== status) {
        return this.state
      }
      this.snooze = snooze
      this.remindLater()
      return this.set(status, true)
    }
    if (this.state.dismissed) {
      return this.state
    }
    try {
      if (action === 'view' && status === 'available' && !this.state.canInstall) {
        await this.options.source.open(this.pending.version)
      } else if (
        channel === 'mac' &&
        this.pending.mac &&
        this.options.source.download &&
        this.options.restart
      ) {
        if (action === 'download' && status === 'available') {
          this.set('downloading')
          this.downloaded = await this.options.source.download(version, this.pending.mac)
          return this.set('ready')
        }
        if (action === 'restart' && status === 'ready' && this.downloaded) {
          this.set('restarting')
          await this.options.restart(this.downloaded, (items) => this.review(items))
        }
      }
    } catch (error) {
      const code =
        error instanceof LifecycleError
          ? error.code
          : action === 'download'
            ? 'download'
            : 'unexpected'
      if (action === 'restart') {
        if (code === 'uncertain' || code === 'artifact') {
          this.downloaded = null
          return this.set(code === 'uncertain' ? 'uncertain' : 'available', false, code)
        }
        return this.set('ready', false, code)
      }
      return this.set('available', false, code)
    }
    return this.state
  }
}
