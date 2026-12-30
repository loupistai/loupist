import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import {
  attachOwnerToUnsettledAttempt,
  ensurePersistentNativeErrorHandler,
  hasAnyUnsettledNativeAttempt,
  hasUnsettledNativeAttempt,
  normalizeLoopbackFeed,
  onUnsettledNativeAttemptSettled,
  registerUnsettledNativeAttempt,
  type NativeUpdater
} from './unsettled-native-attempt'

export {
  attachOwnerToUnsettledAttempt,
  ensurePersistentNativeErrorHandler,
  hasAnyUnsettledNativeAttempt,
  hasUnsettledNativeAttempt,
  onUnsettledNativeAttemptSettled,
  type NativeUpdater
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

export type StageOptions = {
  timeoutMs?: number
  resolveTimeoutMs?: () => number
}

export type DownloadedUpdate = {
  version?: string
  digest?: string
  manifestSha256?: string
  native?: NativeUpdater
  verify?(): Promise<void>
  stage(
    beforeSubmit?: () => Promise<void>,
    onSubmit?: () => void,
    options?: StageOptions
  ): Promise<void>
  quitAndInstall(): void
  dispose?(): void
}

const LOOPBACK_FEED = /^http:\/\/127\.0\.0\.1:\d+\/?$/

// Calling MacUpdater.quitAndInstall before Squirrel is ready arms an uncancellable late quit.
export function consentStaging(
  native: NativeUpdater,
  verify: () => Promise<void>,
  install: () => void,
  meta?: ConsentStagingMeta
): DownloadedUpdate {
  ensurePersistentNativeErrorHandler(native)
  let activeFeed: LocalSquirrelFeedHandle | undefined
  let expectedFeed = meta?.prepareFeed ? '' : native.getFeedURL()
  let phase:
    | 'downloaded'
    | 'checking'
    | 'staging'
    | 'ready'
    | 'indeterminate'
    | 'disposed'
    | 'finished' = 'downloaded'

  const closeFeed = (): void => {
    const feed = activeFeed
    activeFeed = undefined
    feed?.close()
  }

  const assertFeed = (): void => {
    if (
      !LOOPBACK_FEED.test(expectedFeed) ||
      normalizeLoopbackFeed(native.getFeedURL()) !== normalizeLoopbackFeed(expectedFeed)
    ) {
      throw new LifecycleError('artifact')
    }
  }

  return {
    version: meta?.version,
    digest: meta?.digest,
    manifestSha256: meta?.manifestSha256,
    native,
    verify,
    async stage(beforeSubmit, onSubmit, options) {
      if (phase === 'indeterminate' || hasUnsettledNativeAttempt(native)) {
        throw new LifecycleError('uncertain')
      }
      if (phase !== 'downloaded') {
        throw new Error('Loupist update cannot be staged')
      }
      phase = 'checking'
      let timer: NodeJS.Timeout | undefined
      let submitted = false
      let timedOut = false
      let settled = false
      let lastAssetUrl: string | undefined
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
          lastAssetUrl = activeFeed.assetUrl
        }
        assertFeed()
        await beforeSubmit?.()
        assertFeed()
        // Recompute stage timeout right before native submission so hashing/handoff time is deducted.
        const timeoutMs = options?.resolveTimeoutMs
          ? options.resolveTimeoutMs()
          : (options?.timeoutMs ?? 120_000)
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
            if (
              normalizeLoopbackFeed(native.getFeedURL()) !== normalizeLoopbackFeed(expectedFeed)
            ) {
              return
            }
            if (
              activeFeed &&
              (!activeFeed.isServed() ||
                typeof updateUrl !== 'string' ||
                updateUrl !== activeFeed.assetUrl)
            ) {
              return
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
          timer = setTimeout(() => {
            timedOut = true
            fail(new LifecycleError('uncertain'))
          }, timeoutMs)
        })
        // Mark submitted only after all pre-submit async and synchronous validations succeed.
        onSubmit?.()
        submitted = true
        phase = 'staging'
        native.checkForUpdates()
        await ready
        phase = 'ready'
      } catch (error) {
        cleanupListeners()
        closeFeed()
        if (timedOut) {
          phase = 'indeterminate'
          registerUnsettledNativeAttempt(native, expectedFeed, lastAssetUrl)
          throw new LifecycleError('uncertain', error)
        }
        // Pre-submit failures and conclusive native rejections reset cleanly for retry.
        phase = 'downloaded'
        throw error
      }
    },
    quitAndInstall() {
      if (
        phase !== 'ready' ||
        normalizeLoopbackFeed(native.getFeedURL()) !== normalizeLoopbackFeed(expectedFeed)
      ) {
        throw new Error('Loupist update is not ready')
      }
      phase = 'finished'
      closeFeed()
      install()
    },
    dispose() {
      closeFeed()
      if (phase === 'ready' || phase === 'checking') {
        phase = 'disposed'
      }
    }
  }
}
