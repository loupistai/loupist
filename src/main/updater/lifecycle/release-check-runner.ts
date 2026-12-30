import type { DownloadedUpdate } from '../mac-install/consent-staging'
import type { LifecycleFailure, LoupistUpdateState } from '../../../shared/loupist/updates'
import { RateLimitError, type Release, type ReleaseSnapshot } from '../../loupist/updates/release'
import type { ReleaseSessionOptions } from './release-source'
import {
  hasMatchingDownload,
  LOCAL_COOLDOWN_MS,
  manualDigestForRelease,
  shouldDropDownloadedOnCheck,
  transientBackoffMs,
  type DiagnosticRecord
} from './release-check-policy'

export type CheckRunnerContext = {
  options: ReleaseSessionOptions
  diagnostic: DiagnosticRecord
  getState: () => LoupistUpdateState
  getPending: () => Release | null
  setPending: (release: Release | null) => void
  getLatest: () => ReleaseSnapshot | undefined
  setLatest: (snapshot: ReleaseSnapshot) => void
  getDownloaded: () => DownloadedUpdate | null
  clearDownloaded: () => void
  isManual: () => boolean
  isSnoozed: (version: string | undefined) => boolean
  remindLater: () => void
  setRateLimitedUntil: (until: number) => void
  getRateLimitedUntil: () => number
  setLocalCooldownUntil: (until: number) => void
  incrementFailures: () => number
  resetFailures: () => void
  schedule: (delay: number) => void
  setStatus: (
    status: LoupistUpdateState['status'],
    dismissed?: boolean,
    failure?: LifecycleFailure,
    extra?: Partial<LoupistUpdateState>
  ) => LoupistUpdateState
  onAutoDownloadAvailable: () => void
}

export function applyReleaseCheckSnapshot(
  ctx: CheckRunnerContext,
  snapshot: ReleaseSnapshot,
  wasReady: boolean
): LoupistUpdateState {
  ctx.setLatest(snapshot)
  ctx.resetFailures()
  ctx.setLocalCooldownUntil(Date.now() + LOCAL_COOLDOWN_MS)
  const { release, notModified } = snapshot
  const state = ctx.getState()
  if (
    state.status === 'downloading' ||
    state.status === 'restarting' ||
    state.status === 'uncertain'
  ) {
    return state
  }
  const pending = ctx.getPending()
  const changed = shouldDropDownloadedOnCheck(pending, release)
  if (!ctx.isManual() && ((pending && !changed) || ctx.getDownloaded())) {
    return state
  }
  if (wasReady && release && !changed && ctx.getDownloaded()) {
    return ctx.setStatus('ready', state.dismissed, undefined, {
      lastCheckFromCache: notModified === true
    })
  }
  if (ctx.getDownloaded() && changed) {
    ctx.clearDownloaded()
  }
  ctx.setPending(release)
  const dismissed = !ctx.isManual() && ctx.isSnoozed(release?.version)
  if (dismissed) {
    ctx.remindLater()
  }
  const next = ctx.setStatus(release ? 'available' : 'current', dismissed, undefined, {
    lastCheckFromCache: notModified === true
  })
  if (release && ctx.getState().mode === 'auto-download' && ctx.getState().canInstall) {
    ctx.onAutoDownloadAvailable()
  }
  return next
}

export function handleReleaseCheckError(
  ctx: CheckRunnerContext,
  error: unknown,
  wasReady: boolean
): LoupistUpdateState {
  const failures = ctx.incrementFailures()
  ctx.diagnostic.stage = 'check'
  ctx.diagnostic.reason = error instanceof RateLimitError ? 'rate-limited' : 'check'
  if (error instanceof RateLimitError) {
    ctx.setRateLimitedUntil(Math.max(ctx.getRateLimitedUntil(), error.retryAfterAt))
  }
  ctx.options.trace('check')
  if (ctx.isManual()) {
    const keepStatus = wasReady ? 'ready' : ctx.getPending() ? 'available' : 'error'
    return ctx.setStatus(keepStatus, ctx.getState().dismissed, 'check')
  }
  ctx.schedule(transientBackoffMs(failures))
  return ctx.getState()
}

export function applyCachedDownloadHydration(
  ctx: CheckRunnerContext,
  release: Release,
  downloaded: DownloadedUpdate,
  setDownloaded: (artifact: DownloadedUpdate) => void
): boolean {
  const state = ctx.getState()
  if (
    state.status === 'uncertain' ||
    !state.canInstall ||
    state.channel !== 'mac' ||
    !release.mac ||
    downloaded.version !== release.version ||
    downloaded.digest !== release.mac.sha256
  ) {
    downloaded.dispose?.()
    return false
  }
  ctx.setPending(release)
  setDownloaded(downloaded)
  const dismissed = ctx.isSnoozed(release.version)
  if (dismissed) {
    ctx.remindLater()
  }
  ctx.setStatus('ready', dismissed)
  return true
}

export function buildNextReleaseState(params: {
  state: LoupistUpdateState
  pending: Release | null
  downloaded: DownloadedUpdate | null
  clearDownloaded: () => void
  armedVersion: string | undefined
  rateLimitedUntil: number
  diagnostic: DiagnosticRecord
  status: LoupistUpdateState['status']
  dismissed: boolean
  failure?: LifecycleFailure
  extra?: Partial<LoupistUpdateState>
  trace: (code: LifecycleFailure | LoupistUpdateState['status']) => void
}): LoupistUpdateState {
  let nextStatus = params.status
  if (
    (nextStatus === 'ready' || nextStatus === 'restarting') &&
    (!params.downloaded || !hasMatchingDownload(params.downloaded.version, params.pending?.version))
  ) {
    params.clearDownloaded()
    nextStatus = params.pending ? 'available' : 'idle'
  }
  const version = params.pending?.version
  params.trace(params.failure ?? nextStatus)
  if (params.failure) {
    params.diagnostic.reason = params.failure
  }
  return {
    ...params.state,
    status: nextStatus,
    version,
    dismissed: params.dismissed,
    failure: params.failure,
    manualSha256: manualDigestForRelease(params.state.channel, params.pending),
    installOnQuit: nextStatus === 'ready' && params.armedVersion === version ? true : undefined,
    retryAfterAt: params.rateLimitedUntil > Date.now() ? params.rateLimitedUntil : undefined,
    progress: undefined,
    ...(params.failure !== 'instance' ? { blockers: undefined } : {}),
    ...params.extra
  }
}

export function startTimerIfNeeded(
  state: LoupistUpdateState,
  delay: number,
  rateLimitedUntil: number,
  transientFailures: number,
  schedule: (nextDelay: number) => void,
  checkAutomatically: () => Promise<void>,
  hourMs: number
): NodeJS.Timeout | undefined {
  const store = state.channel === 'store'
  if (!store && state.mode === 'manual') {
    return undefined
  }
  const wait = Math.max(delay, store ? 0 : Math.min(4 * hourMs, rateLimitedUntil - Date.now()))
  const timer = setTimeout(() => {
    schedule(
      !store && transientFailures > 0
        ? transientBackoffMs(transientFailures)
        : (store ? 6 : 4) * hourMs
    )
    void checkAutomatically()
  }, wait)
  timer.unref()
  return timer
}

export function startReminderTimer(
  until: number | undefined,
  active: boolean,
  onDue: () => void,
  hourMs: number
): NodeJS.Timeout | undefined {
  if (!until || !active) {
    return undefined
  }
  const timer = setTimeout(onDue, Math.max(0, Math.min(24 * hourMs, until - Date.now())))
  timer.unref()
  return timer
}

export async function applyModeUpdate(params: {
  state: LoupistUpdateState
  requested: LoupistUpdateState['mode']
  normalize: (
    mode: NonNullable<LoupistUpdateState['mode']>
  ) => NonNullable<LoupistUpdateState['mode']>
  preferences: ReleaseSessionOptions['preferences']
  isManual: () => boolean
  setState: (state: LoupistUpdateState) => void
  abortActiveCheck: () => void
  schedule: () => void
  publish: (state: LoupistUpdateState) => void
  onAutoDownloadAvailable: () => void
}): Promise<LoupistUpdateState> {
  if (!params.requested) {
    return params.state
  }
  const mode = params.normalize(params.requested)
  if (!params.preferences || mode === params.state.mode) {
    return params.state
  }
  await params.preferences.save({ mode, automatic: mode !== 'manual' })
  const next: LoupistUpdateState = { ...params.state, mode, automatic: mode !== 'manual' }
  params.setState(next)
  if (mode === 'manual' && !params.isManual()) {
    params.abortActiveCheck()
  }
  params.schedule()
  params.publish(next)
  if (mode === 'auto-download' && next.status === 'available' && next.canInstall) {
    params.onAutoDownloadAvailable()
  }
  return next
}

export async function runReleaseCheckRequest(params: {
  ctx: CheckRunnerContext
  channel: 'nsis' | 'mac'
  manual: boolean
  signal: AbortSignal
  isCurrent: () => boolean
  onDone: () => void
}): Promise<LoupistUpdateState> {
  const { ctx, channel, manual, signal, isCurrent, onDone } = params
  const source = ctx.options.source
  if (!source) {
    return ctx.getState()
  }
  const wasReady = ctx.getState().status === 'ready'
  if (manual && !wasReady) {
    ctx.setStatus('checking', ctx.getState().dismissed)
  }
  try {
    const snapshot = await source.check(
      ctx.options.current,
      channel,
      async (time) => {
        ctx.setRateLimitedUntil(time)
        await ctx.options.preferences
          ?.save({ retryAt: time })
          .catch(() => ctx.options.trace('preferences'))
      },
      signal,
      ctx.getLatest()
    )
    return isCurrent() && !signal.aborted
      ? applyReleaseCheckSnapshot(ctx, snapshot, wasReady)
      : ctx.getState()
  } catch (error) {
    return isCurrent() && !signal.aborted
      ? handleReleaseCheckError(ctx, error, wasReady)
      : ctx.getState()
  } finally {
    if (isCurrent()) {
      onDone()
    }
  }
}
