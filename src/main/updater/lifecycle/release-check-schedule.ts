import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import type { ReleaseSessionOptions } from './release-source'
import { startStoreCheck, transientBackoffMs, type DiagnosticRecord } from './release-check-policy'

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
  getState: () => LoupistUpdateState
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
  const initial = params.getState()
  if (!params.requested) {
    return initial
  }
  const mode = params.normalize(params.requested)
  if (!params.preferences || mode === initial.mode) {
    return initial
  }
  await params.preferences.save({ mode, automatic: mode !== 'manual' })
  const latest = params.getState()
  const next: LoupistUpdateState = { ...latest, mode, automatic: mode !== 'manual' }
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

export type ActiveUncertainReconcile = {
  revision: number
  promise: Promise<LoupistUpdateState>
}

export async function runUncertainReconcile(
  status: LoupistUpdateState['status'],
  reconcile: ReleaseSessionOptions['reconcile'],
  setStatus: (
    next: LoupistUpdateState['status'],
    dismissed?: boolean,
    failure?: LoupistUpdateState['failure']
  ) => LoupistUpdateState,
  getLatest: () => LoupistUpdateState,
  isCurrent: () => boolean = () => true
): Promise<LoupistUpdateState> {
  if (status !== 'uncertain' || !reconcile) {
    return getLatest()
  }
  const outcome = await reconcile()
  if (!isCurrent() || getLatest().status !== 'uncertain') {
    return getLatest()
  }
  if (outcome === 'installed') {
    return setStatus('idle')
  }
  if (outcome === 'interrupted') {
    return setStatus('idle', false, 'interrupted')
  }
  return getLatest()
}

/** Share one in-flight reconciliation per session revision so overlapping checks never read ENOENT. */
export function coalesceUncertainReconcile(params: {
  getLatest: () => LoupistUpdateState
  reconcile: ReleaseSessionOptions['reconcile']
  getRevision: () => number
  getActive: () => ActiveUncertainReconcile | null
  setActive: (next: ActiveUncertainReconcile | null) => void
  setStatus: (
    next: LoupistUpdateState['status'],
    dismissed?: boolean,
    failure?: LoupistUpdateState['failure']
  ) => LoupistUpdateState
}): Promise<LoupistUpdateState> {
  const { getLatest, reconcile, getRevision, getActive, setActive, setStatus } = params
  const status = getLatest().status
  if (status !== 'uncertain' || !reconcile) {
    return Promise.resolve(getLatest())
  }
  const revision = getRevision()
  const active = getActive()
  if (active?.revision === revision) {
    return active.promise
  }
  const promise = runUncertainReconcile(
    status,
    reconcile,
    setStatus,
    getLatest,
    () => revision === getRevision()
  ).finally(() => {
    if (getActive()?.promise === promise) {
      setActive(null)
    }
  })
  setActive({ revision, promise })
  return promise
}

export function runStoreCheckIfReady(params: {
  check: ((signal: AbortSignal) => Promise<boolean>) | undefined
  manual: boolean
  checking: Promise<LoupistUpdateState> | null
  state: LoupistUpdateState
  diagnostic: DiagnosticRecord
  isManual: () => boolean
  setManual: (manual: boolean) => void
  isSnoozed: () => boolean
  remindLater: () => void
  getState: () => LoupistUpdateState
  setStatus: (
    s: LoupistUpdateState['status'],
    d?: boolean,
    f?: LoupistUpdateState['failure'],
    e?: Partial<LoupistUpdateState>
  ) => LoupistUpdateState
  setRequest: (controller: AbortController) => void
  onDone: () => void
}): Promise<LoupistUpdateState> | null {
  if (!params.check) {
    return null
  }
  const hadOffer = params.state.status === 'available'
  if (params.manual) {
    params.setManual(true)
    if (params.state.status !== 'checking') {
      params.setStatus('checking')
    }
  }
  if (params.checking) {
    return params.checking
  }
  params.setManual(params.manual)
  const request = new AbortController()
  params.setRequest(request)
  return startStoreCheck({
    check: params.check,
    signal: request.signal,
    hadOffer,
    isManual: params.isManual,
    isSnoozed: params.isSnoozed,
    remindLater: params.remindLater,
    diagnostic: params.diagnostic,
    getState: params.getState,
    set: params.setStatus,
    onDone: params.onDone
  })
}
