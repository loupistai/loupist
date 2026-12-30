import { randomUUID } from 'node:crypto'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import type { InterruptItem, LoupistUpdateState } from '../../../shared/loupist/updates'
import { ReleaseChecks } from './release-checks'

const hour = 60 * 60_000

export class ReleaseSession extends ReleaseChecks {
  private answer?: (approved: boolean) => void

  override stop(): void {
    this.answer?.(false)
    super.stop()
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
    if (channel === 'store' && this.options.store && args.length === 1) {
      if (action === 'check') {
        return this.checkStore(true)
      }
      if (status === 'available') {
        if (action === 'show' || action === 'dismiss') {
          return this.set(status, action === 'dismiss')
        }
        if (action === 'open-store') {
          try {
            await this.options.store.open()
            if (this.state.failure === 'store-open') {
              return this.set('available')
            }
          } catch {
            if (this.state.status === 'available') {
              return this.set(status, false, 'store-open')
            }
          }
        }
      }
      return this.state
    }
    const source = this.options.source
    if (!source || (channel !== 'mac' && channel !== 'nsis')) {
      return this.state
    }
    if ((action === 'enable' || action === 'disable') && args.length === 1) {
      return this.setAutomatic(action === 'enable')
    }
    if (action === 'check' && args.length === 1) {
      return this.checkNow(channel)
    }
    if (
      args.length !== 2 ||
      !this.pending ||
      version !== this.pending.version ||
      (status !== 'available' && status !== 'ready')
    ) {
      return this.state
    }
    if (action === 'show' && this.state.dismissed) {
      await this.options.preferences?.save({ snooze: undefined })
      this.snooze = undefined
      clearTimeout(this.reminder)
      return this.pending?.version === version && this.state.status === status
        ? this.set(status)
        : this.state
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
        await source.open(this.pending.version)
      } else if (channel === 'mac' && this.pending.mac && source.download && this.options.restart) {
        if (action === 'download' && status === 'available') {
          this.abortActiveCheck()
          const targetVersion = this.pending.version
          const targetDigest = this.pending.mac.sha256
          const targetAssets = { ...this.pending.mac }
          const generation = ++this.downloadGeneration
          this.set('downloading')
          const artifact = await source.download(
            targetVersion,
            targetAssets,
            ({ percent, transferred, total, bytesPerSecond }) => {
              if (
                generation !== this.downloadGeneration ||
                this.state.status !== 'downloading' ||
                this.state.version !== targetVersion ||
                !Number.isFinite(percent)
              ) {
                return
              }
              this.state = {
                ...this.state,
                progress: {
                  percent: Math.min(100, Math.max(0, percent)),
                  transferred,
                  total,
                  bytesPerSecond
                }
              }
              this.options.publish(this.state)
            }
          )
          const versionMismatch =
            artifact.version !== undefined && artifact.version !== targetVersion
          const digestMismatch = artifact.digest !== undefined && artifact.digest !== targetDigest
          if (
            generation !== this.downloadGeneration ||
            this.state.status !== 'downloading' ||
            this.pending?.version !== targetVersion ||
            this.pending.mac?.sha256 !== targetDigest ||
            versionMismatch ||
            digestMismatch
          ) {
            artifact.dispose?.()
            this.downloaded = null
            return this.set('available', false, 'artifact')
          }
          this.downloaded = artifact
          return this.set('ready')
        }
        if (action === 'restart' && status === 'ready' && this.downloaded) {
          const expectedVersion = this.pending.version
          const expectedDigest = this.pending.mac.sha256
          if (
            version !== expectedVersion ||
            (this.downloaded.version !== undefined &&
              this.downloaded.version !== expectedVersion) ||
            (this.downloaded.digest !== undefined && this.downloaded.digest !== expectedDigest)
          ) {
            this.downloaded.dispose?.()
            this.downloaded = null
            this.set('available', false, 'artifact')
            void this.checkNow(channel)
            return this.state
          }
          this.set('restarting')
          await this.options.restart(this.downloaded, (items) => this.review(items), {
            version: expectedVersion,
            digest: expectedDigest
          })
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
