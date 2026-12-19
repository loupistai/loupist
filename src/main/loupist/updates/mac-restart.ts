import { once } from 'node:events'

type NativeUpdater = NodeJS.EventEmitter & {
  checkForUpdates(): void
  getFeedURL(): string
}

export type MacRestart = {
  version?: string
  stage(beforeSubmit?: () => Promise<void>, onSubmit?: () => void): Promise<void>
  quitAndInstall(): void
}

// Calling MacUpdater.quitAndInstall before Squirrel is ready arms an uncancellable late quit.
export function macRestart(
  native: NativeUpdater,
  verify: () => Promise<void>,
  install: () => void
): MacRestart {
  const feed = native.getFeedURL()
  const assertFeed = () => {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(feed) || native.getFeedURL() !== feed) {
      throw new Error('stage_invalid')
    }
  }
  let phase: 'downloaded' | 'checking' | 'staging' | 'ready' | 'finished' = 'downloaded'
  return {
    async stage(beforeSubmit, onSubmit) {
      if (phase !== 'downloaded') {
        throw new Error('Loupist update cannot be staged')
      }
      phase = 'checking'
      const abort = new AbortController()
      const cancel = (): void => abort.abort()
      let timer: NodeJS.Timeout | undefined
      try {
        try {
          await verify()
        } catch (cause) {
          throw new Error('stage_invalid', { cause })
        }
        assertFeed()
        await beforeSubmit?.()
        timer = setTimeout(cancel, 120_000)
        native.once('update-not-available', cancel)
        const ready = once(native, 'update-downloaded', { signal: abort.signal })
        await Promise.all([
          ready,
          Promise.resolve().then(() => {
            assertFeed()
            onSubmit?.()
            phase = 'staging'
            native.checkForUpdates()
          })
        ])
        phase = 'ready'
      } finally {
        if (phase === 'checking') {
          phase = 'downloaded'
        }
        clearTimeout(timer)
        native.removeListener('update-not-available', cancel)
        cancel()
      }
    },
    quitAndInstall() {
      if (phase !== 'ready' || native.getFeedURL() !== feed) {
        throw new Error('Loupist update is not ready')
      }
      phase = 'finished'
      install()
    }
  }
}
