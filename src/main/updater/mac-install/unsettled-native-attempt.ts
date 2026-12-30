import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'

export type NativeUpdater = NodeJS.EventEmitter & {
  checkForUpdates(): void
  getFeedURL(): string
}

type UnsettledAttempt = {
  id: number
  expectedFeed: string
  expectedAssetUrl?: string
  owners: Set<() => Promise<void>>
  onSettled: Set<() => void>
}

export const normalizeLoopbackFeed = (url: string): string =>
  url.endsWith('/') ? url.slice(0, -1) : url

const protectedNativeEmitters = new WeakSet<NativeUpdater>()
const unsettledNativeAttempts = new WeakMap<NativeUpdater, UnsettledAttempt>()
let activeUnsettledAttemptCount = 0
let nextAttemptId = 1

/** Retain a persistent error listener so late native failures never crash the main process. */
export function ensurePersistentNativeErrorHandler(native: NativeUpdater): void {
  if (protectedNativeEmitters.has(native)) {
    return
  }
  protectedNativeEmitters.add(native)
  native.on('error', (error: unknown) => {
    recordUpdaterLifecycle(
      'native_updater_error',
      { errorType: error instanceof Error ? error.name : typeof error },
      { level: 'warn', message: 'Native macOS updater emitted an error event' }
    )
  })
}

export function hasAnyUnsettledNativeAttempt(): boolean {
  return activeUnsettledAttemptCount > 0
}

export function hasUnsettledNativeAttempt(native: NativeUpdater): boolean {
  return unsettledNativeAttempts.has(native)
}

export function attachOwnerToUnsettledAttempt(
  native: NativeUpdater,
  releaseOwner: () => Promise<void>
): boolean {
  const attempt = unsettledNativeAttempts.get(native)
  if (!attempt) {
    return false
  }
  attempt.owners.add(releaseOwner)
  return true
}

export function onUnsettledNativeAttemptSettled(
  native: NativeUpdater,
  listener: () => void
): boolean {
  const attempt = unsettledNativeAttempts.get(native)
  if (!attempt) {
    return false
  }
  attempt.onSettled.add(listener)
  return true
}

export function registerUnsettledNativeAttempt(
  native: NativeUpdater,
  expectedFeed: string,
  expectedAssetUrl?: string
): void {
  if (unsettledNativeAttempts.has(native)) {
    return
  }
  const attempt: UnsettledAttempt = {
    id: nextAttemptId++,
    expectedFeed,
    expectedAssetUrl,
    owners: new Set<() => Promise<void>>(),
    onSettled: new Set<() => void>()
  }
  unsettledNativeAttempts.set(native, attempt)
  activeUnsettledAttemptCount++

  const settle = (): void => {
    if (unsettledNativeAttempts.get(native) !== attempt) {
      return
    }
    unsettledNativeAttempts.delete(native)
    activeUnsettledAttemptCount = Math.max(0, activeUnsettledAttemptCount - 1)
    native.removeListener('update-downloaded', onLateDownloaded)
    native.removeListener('update-not-available', settle)
    native.removeListener('error', settle)
    const ownerReleases = [...attempt.owners].map((release) => release().catch(() => undefined))
    const listeners = [...attempt.onSettled]
    void Promise.allSettled(ownerReleases).then(() => {
      for (const listener of listeners) {
        try {
          listener()
        } catch {
          // Never propagate listener errors out of native settlement.
        }
      }
    })
  }
  const onLateDownloaded = (
    _event: unknown,
    _notes?: unknown,
    _name?: unknown,
    _date?: unknown,
    updateUrl?: unknown
  ): void => {
    if (
      normalizeLoopbackFeed(native.getFeedURL()) !== normalizeLoopbackFeed(attempt.expectedFeed)
    ) {
      return
    }
    if (
      attempt.expectedAssetUrl &&
      (typeof updateUrl !== 'string' || updateUrl !== attempt.expectedAssetUrl)
    ) {
      return
    }
    settle()
  }
  native.on('update-downloaded', onLateDownloaded)
  native.on('update-not-available', settle)
  native.on('error', settle)
}
