import { restartBlocked, waitForIdle } from './drain'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import { checkLatestRelease, type MacAssets, type Release, type ReleaseSnapshot } from './release'
import type { MacRestart } from './mac-restart'
import type { Snooze, updatePreferences } from './preferences'

const hour = 60 * 60_000

type Options = {
  channel: LoupistUpdateState['channel']
  current: string
  preferences?: Awaited<ReturnType<typeof updatePreferences>>
  publish: (state: LoupistUpdateState) => void
  open: (url: string) => Promise<void>
  install?: {
    download: (version: string, assets: MacAssets) => Promise<MacRestart>
    restart: (update: MacRestart) => Promise<void>
    captureApproval?: () => () => boolean
  }
}

export class LoupistUpdates {
  private state: LoupistUpdateState
  private pending: Release | null = null
  private latest?: ReleaseSnapshot
  private snooze?: Snooze
  private reminder?: NodeJS.Timeout
  private cancelWait?: () => void
  private deferredVersion?: string
  private downloaded: MacRestart | null = null
  private checking: Promise<LoupistUpdateState> | null = null
  private nextCheck = 0
  private timer?: NodeJS.Timeout
  private request?: AbortController
  private manual = false
  private readonly options: Options

  constructor(options: Options) {
    this.options = options
    this.state = {
      channel: options.channel,
      status: 'idle',
      canInstall: options.channel === 'mac' && !!options.install
    }
    if (options.preferences && (options.channel === 'mac' || options.channel === 'nsis')) {
      this.nextCheck = options.preferences.retryAt
      this.snooze = options.preferences.snooze
      this.deferredVersion = options.preferences.deferred?.version
      this.state.automatic = options.preferences.automatic
      this.schedule()
    }
  }

  stop(): void {
    this.cancelWait?.()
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

  private clearDeferral() {
    this.cancelWait?.()
    this.cancelWait = undefined
    if (this.deferredVersion) {
      this.deferredVersion = undefined
      void this.options.preferences?.save({ deferred: undefined }).catch(() => {})
    }
  }

  private async deferRestart(version: string) {
    this.clearDeferral()
    this.deferredVersion = version
    const approved = this.options.install?.captureApproval?.()
    if (approved) {
      this.cancelWait = waitForIdle(approved, (valid) => {
        this.cancelWait = undefined
        if (valid && this.state.restartDeferred === 'waiting') {
          void this.command('restart', version)
        } else {
          this.set(this.state.status, this.state.dismissed)
        }
      })
    }
    this.set('ready')
    await this.options.preferences
      ?.save({ deferred: { version, reason: 'active-work' } })
      .catch(() => {})
    return this.state
  }

  private set(status: LoupistUpdateState['status'], dismissed = false): LoupistUpdateState {
    const version = this.pending?.version
    // A persisted deferral explains the pause. Only the original desktop may resume an approved restart.
    const restartDeferred =
      version && this.deferredVersion === version && this.options.install
        ? this.cancelWait
          ? 'waiting'
          : 'review'
        : undefined
    this.state = { ...this.state, status, version, dismissed, restartDeferred }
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
      this.latest = await checkLatestRelease(
        this.options.current,
        channel,
        async (time) => {
          this.nextCheck = time
          await this.options.preferences?.save({ retryAt: time }).catch(() => {})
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
      if (release?.version !== this.deferredVersion) {
        this.clearDeferral()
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
      if (this.manual && this.pending) {
        this.set('available')
        return { ...this.state, status: 'error' }
      }
      return this.manual ? this.set('error') : this.state
    } finally {
      this.checking = null
      this.request = undefined
    }
  }

  async command(...args: unknown[]): Promise<LoupistUpdateState> {
    const [action, version] = args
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
        return status === 'idle' ? this.set('error') : this.state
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
      this.clearDeferral()
      const snooze = { version, until: Date.now() + 24 * hour }
      if (this.state.restartDeferred) {
        this.set(status)
      }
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
        await this.options.open(
          `https://github.com/loupistai/loupist/releases/tag/v${this.pending.version}`
        )
      } else if (channel === 'mac' && this.pending.mac && this.options.install) {
        const install = this.options.install
        if (action === 'download' && status === 'available') {
          this.set('downloading')
          this.downloaded = await install.download(version, this.pending.mac)
          return this.set('ready')
        }
        if (action === 'restart' && status === 'ready' && this.downloaded) {
          if (restartBlocked('update')) {
            return await this.deferRestart(version)
          }
          this.clearDeferral()
          this.set('restarting')
          await install.restart(this.downloaded)
        }
      }
    } catch (error) {
      if (action === 'restart') {
        if (
          error instanceof Error &&
          ['stage_uncertain', 'stage_invalid'].includes(error.message)
        ) {
          this.downloaded = null
          return this.set(error.message === 'stage_uncertain' ? 'uncertain' : 'available')
        }
        this.deferredVersion = version
        return this.set('ready')
      }
      this.pending = null
      this.downloaded = null
      return this.set('error')
    }
    return this.state
  }
}
