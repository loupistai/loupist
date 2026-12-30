import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'

export type NativeUpdater = NodeJS.EventEmitter & {
  checkForUpdates(): void
  getFeedURL(): string
}

export type LocalSquirrelFeedHandle = {
  feedUrl: string
  assetUrl: string
  isServed: () => boolean
  close: () => void
}

export type ConsentStagingMeta = {
  version?: string
  digest?: string
  manifestSha256?: string
  prepareFeed?: () => Promise<LocalSquirrelFeedHandle>
}

export type DownloadedUpdate = {
  version?: string
  digest?: string
  manifestSha256?: string
  verify?(): Promise<void>
  stage(
    beforeSubmit?: () => Promise<void>,
    onSubmit?: () => void,
    options?: { timeoutMs?: number }
  ): Promise<void>
  quitAndInstall(): void
  dispose?(): void
}

const LOOPBACK_FEED = /^http:\/\/127\.0\.0\.1:\d+\/?$/
const normalizeFeed = (url: string): string => (url.endsWith('/') ? url.slice(0, -1) : url)

// Calling MacUpdater.quitAndInstall before Squirrel is ready arms an uncancellable late quit.
export function consentStaging(
  native: NativeUpdater,
  verify: () => Promise<void>,
  install: () => void,
  meta?: ConsentStagingMeta
): DownloadedUpdate {
  let activeFeed: LocalSquirrelFeedHandle | undefined
  let expectedFeed = meta?.prepareFeed ? '' : native.getFeedURL()
  let phase: 'downloaded' | 'checking' | 'staging' | 'ready' | 'finished' | 'failed' = 'downloaded'

  const closeFeed = (): void => {
    const feed = activeFeed
    activeFeed = undefined
    feed?.close()
  }

  const assertFeed = (): void => {
    if (
      !LOOPBACK_FEED.test(expectedFeed) ||
      normalizeFeed(native.getFeedURL()) !== normalizeFeed(expectedFeed)
    ) {
      throw new LifecycleError('artifact')
    }
  }

  return {
    version: meta?.version,
    digest: meta?.digest,
    manifestSha256: meta?.manifestSha256,
    verify,
    async stage(beforeSubmit, onSubmit, options) {
      if (phase !== 'downloaded') {
        throw new Error('Loupist update cannot be staged')
      }
      phase = 'checking'
      let timer: NodeJS.Timeout | undefined
      let submitted = false
      let settled = false
      let onDownloaded:
        | ((
            event: unknown,
            notes?: unknown,
            name?: unknown,
            date?: unknown,
            updateUrl?: unknown
          ) => void)
        | undefined
      let onError: ((error: unknown) => void) | undefined
      let onNotAvailable: (() => void) | undefined
      const cleanupListeners = (): void => {
        if (onDownloaded) {
          native.removeListener('update-downloaded', onDownloaded)
        }
        if (onError) {
          native.removeListener('error', onError)
        }
        if (onNotAvailable) {
          native.removeListener('update-not-available', onNotAvailable)
        }
        clearTimeout(timer)
      }
      try {
        try {
          await verify()
        } catch (cause) {
          throw new LifecycleError('artifact', cause)
        }
        if (meta?.prepareFeed) {
          activeFeed = await meta.prepareFeed()
          expectedFeed = activeFeed.feedUrl
        }
        assertFeed()
        await beforeSubmit?.()
        assertFeed()
        const ready = new Promise<void>((resolve, reject) => {
          const fail = (error: unknown): void => {
            if (settled) {
              return
            }
            settled = true
            cleanupListeners()
            reject(error)
          }
          onDownloaded = (_event, _notes, _name, _date, updateUrl) => {
            if (settled || !submitted) {
              return
            }
            if (normalizeFeed(native.getFeedURL()) !== normalizeFeed(expectedFeed)) {
              return
            }
            if (activeFeed) {
              if (!activeFeed.isServed()) {
                return
              }
              if (
                typeof updateUrl === 'string' &&
                updateUrl.length > 0 &&
                updateUrl !== activeFeed.assetUrl
              ) {
                return
              }
            }
            settled = true
            cleanupListeners()
            resolve()
          }
          onError = (error) =>
            fail(error instanceof Error ? error : new Error('Squirrel staging failed'))
          onNotAvailable = () => fail(new Error('Update not available during staging'))
          native.on('update-downloaded', onDownloaded)
          native.once('error', onError)
          native.once('update-not-available', onNotAvailable)
          timer = setTimeout(
            () => fail(new Error('Squirrel staging timed out')),
            options?.timeoutMs ?? 120_000
          )
        })
        submitted = true
        phase = 'staging'
        onSubmit?.()
        native.checkForUpdates()
        await ready
        phase = 'ready'
      } catch (error) {
        cleanupListeners()
        closeFeed()
        phase = submitted ? 'failed' : 'downloaded'
        throw error
      }
    },
    quitAndInstall() {
      if (phase !== 'ready' || normalizeFeed(native.getFeedURL()) !== normalizeFeed(expectedFeed)) {
        throw new Error('Loupist update is not ready')
      }
      phase = 'finished'
      closeFeed()
      install()
    },
    dispose() {
      closeFeed()
      if (phase === 'ready' || phase === 'checking') {
        phase = 'failed'
      }
    }
  }
}
