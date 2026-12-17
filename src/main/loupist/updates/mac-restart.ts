import { once } from 'node:events'

type NativeUpdater = NodeJS.EventEmitter & {
  checkForUpdates(): void
  getFeedURL(): string
}

export type MacRestart = {
  stage(): Promise<void>
  quitAndInstall(): void
}

// Calling MacUpdater.quitAndInstall before Squirrel is ready arms an uncancellable late quit.
export function macRestart(
  native: NativeUpdater,
  verify: () => Promise<void>,
  install: () => void
): MacRestart {
  const feed = native.getFeedURL()
  let phase: 'downloaded' | 'staging' | 'ready' | 'finished' = 'downloaded'
  return {
    async stage() {
      if (phase !== 'downloaded' || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(feed)) {
        throw new Error('Loupist update cannot be staged')
      }
      phase = 'staging'
      await verify()
      if (native.getFeedURL() !== feed) {
        throw new Error('Loupist update changed')
      }
      const abort = new AbortController()
      const cancel = (): void => abort.abort()
      const timer = setTimeout(cancel, 120_000)
      native.once('update-not-available', cancel)
      try {
        const ready = once(native, 'update-downloaded', { signal: abort.signal })
        await Promise.all([ready, Promise.resolve().then(() => native.checkForUpdates())])
        phase = 'ready'
      } finally {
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
