import type {
  LifecycleFailure,
  LoupistUpdateBlocker,
  LoupistUpdateMode,
  LoupistUpdateState
} from '../../../shared/loupist/updates'
import {
  isUpdateDiagnosticReason,
  type RedactedUpdateDiagnosticSummary,
  type UpdateDiagnosticReason,
  type UpdateDiagnosticStage
} from '../../../shared/loupist/update-details'
import type { Release } from '../../loupist/updates/release'
import type { Snooze, StoreSnooze } from '../../loupist/updates/preferences'
import type { ReleaseSessionOptions } from './release-source'

export const HOUR_MS = 60 * 60_000
export const LOCAL_COOLDOWN_MS = 60_000
const BACKOFF_HOURS = [1, 2, 4, 6] as const

export type DiagnosticRecord = {
  stage?: UpdateDiagnosticStage
  reason?: UpdateDiagnosticReason
  errno?: string
  attempt: number
  submitted?: boolean
  blockerKinds?: readonly LoupistUpdateBlocker['kind'][]
}

export function transientBackoffMs(failureCount: number): number {
  const index = Math.min(BACKOFF_HOURS.length - 1, Math.max(0, failureCount - 1))
  return BACKOFF_HOURS[index] * HOUR_MS
}

export function resolveInitialMode(
  channel: LoupistUpdateState['channel'],
  canInstall: boolean,
  preferredMode?: LoupistUpdateMode,
  legacyAutomatic?: boolean
): LoupistUpdateMode | undefined {
  if (channel !== 'mac' && channel !== 'nsis') {
    return undefined
  }
  const mode = preferredMode ?? (legacyAutomatic === true ? 'notify' : 'manual')
  return mode === 'auto-download' && (!canInstall || channel !== 'mac') ? 'notify' : mode
}

export function normalizeModeForChannel(
  channel: LoupistUpdateState['channel'],
  canInstall: boolean,
  mode: LoupistUpdateMode
): LoupistUpdateMode {
  return mode === 'auto-download' && (channel !== 'mac' || !canInstall) ? 'notify' : mode
}

export function manualDigestForRelease(
  channel: LoupistUpdateState['channel'],
  release: Release | null
): string | undefined {
  if (!release) {
    return undefined
  }
  return channel === 'mac'
    ? release.mac?.dmgSha256
    : channel === 'nsis'
      ? release.windows?.sha256
      : undefined
}

export function buildDiagnosticSummary(
  state: LoupistUpdateState,
  diagnostic: DiagnosticRecord,
  rateLimitedUntil: number
): RedactedUpdateDiagnosticSummary {
  return {
    appVersion: state.currentVersion,
    platform: process.platform,
    arch: process.arch,
    channel: state.channel,
    status: state.status,
    mode: state.mode,
    canCheck: state.canCheck,
    canInstall: state.canInstall,
    targetVersion: state.version,
    stage: diagnostic.stage,
    reason: diagnostic.reason ?? state.failure,
    errno: diagnostic.errno,
    attempt: diagnostic.attempt || undefined,
    submitted: diagnostic.submitted,
    installOnQuit: state.installOnQuit,
    retryAfterAt: rateLimitedUntil > Date.now() ? rateLimitedUntil : state.retryAfterAt,
    blockerKinds: diagnostic.blockerKinds
  }
}

export function applyStageDiagnostic(
  diagnostic: DiagnosticRecord,
  info: {
    stage: UpdateDiagnosticStage
    reason?: string
    errno?: string
    submitted?: boolean
    blockerKinds?: readonly LoupistUpdateBlocker['kind'][]
  }
): void {
  diagnostic.stage = info.stage
  if (info.errno) {
    diagnostic.errno = info.errno
  }
  if (info.submitted !== undefined) {
    diagnostic.submitted = info.submitted
  }
  if (info.blockerKinds) {
    diagnostic.blockerKinds = info.blockerKinds
  }
  if (info.reason && isUpdateDiagnosticReason(info.reason)) {
    diagnostic.reason = info.reason
  }
}

export function createInitialReleaseState(
  channel: LoupistUpdateState['channel'],
  current: string,
  initialStatus: LoupistUpdateState['status'] | undefined,
  canInstall: boolean,
  mode: LoupistUpdateMode | undefined,
  storeProductId: string | undefined,
  hasStore: boolean,
  failure: LifecycleFailure | undefined
): LoupistUpdateState {
  return {
    channel,
    status: initialStatus ?? 'idle',
    currentVersion: current,
    canCheck: channel === 'store' ? hasStore : channel !== 'disabled',
    canInstall,
    ...(mode ? { mode, automatic: mode !== 'manual' } : {}),
    ...(channel === 'store' && storeProductId ? { storeProductId } : {}),
    failure
  }
}

export function computeNextScheduleWait(
  delay: number,
  isStore: boolean,
  rateLimitedUntil: number
): number {
  return Math.max(delay, isStore ? 0 : Math.min(4 * HOUR_MS, rateLimitedUntil - Date.now()))
}

export function canCheckAutomatically(
  state: LoupistUpdateState,
  checking: boolean,
  rateLimitedUntil: number,
  localCooldownUntil: number
): boolean {
  const now = Date.now()
  return (
    state.mode !== 'manual' &&
    !!state.mode &&
    (state.channel === 'nsis' || state.channel === 'mac') &&
    !checking &&
    state.status !== 'downloading' &&
    state.status !== 'ready' &&
    state.status !== 'uncertain' &&
    state.status !== 'restarting' &&
    now >= rateLimitedUntil &&
    now >= localCooldownUntil
  )
}

export function hasMatchingDownload(
  downloaded: { version?: string; digest?: string } | null,
  pending: Release | null
): boolean {
  if (!downloaded || !pending) {
    return false
  }
  const versionOk = downloaded.version === undefined || downloaded.version === pending.version
  const digestOk =
    downloaded.digest === undefined ||
    (pending.mac?.sha256 !== undefined && downloaded.digest === pending.mac.sha256)
  return versionOk && digestOk
}

export function shouldDropDownloadedOnCheck(
  current: Release | null,
  next: Release | null
): boolean {
  return (
    current?.version !== next?.version ||
    current?.mac?.sha256 !== next?.mac?.sha256 ||
    current?.mac?.manifestSha256 !== next?.mac?.manifestSha256
  )
}

export function startStoreCheck(params: {
  check: (signal: AbortSignal) => Promise<boolean>
  signal: AbortSignal
  hadOffer: boolean
  isManual: () => boolean
  isSnoozed: () => boolean
  remindLater: () => void
  diagnostic: DiagnosticRecord
  getState: () => LoupistUpdateState
  set: (
    status: LoupistUpdateState['status'],
    dismissed?: boolean,
    failure?: LifecycleFailure,
    extra?: Partial<LoupistUpdateState>
  ) => LoupistUpdateState
  onDone: () => void
}): Promise<LoupistUpdateState> {
  return params
    .check(params.signal)
    .then((available) => {
      if (params.signal.aborted) {
        return params.getState()
      }
      const snoozed = available && !params.isManual() && params.isSnoozed()
      if (snoozed) {
        params.remindLater()
      }
      return params.set(available ? 'available' : 'current', snoozed, undefined, {
        lastCheckFromCache: false
      })
    })
    .catch(() => {
      if (!params.isManual() || params.signal.aborted) {
        return params.getState()
      }
      params.diagnostic.stage = 'check'
      params.diagnostic.reason = 'store-check'
      return params.set(params.hadOffer ? 'available' : 'error', false, 'store-check')
    })
    .finally(params.onDone)
}

export function initializeCheckSession(options: ReleaseSessionOptions): {
  state: LoupistUpdateState
  diagnostic: DiagnosticRecord
  rateLimitedUntil: number
  snooze?: Snooze
  storeSnooze?: StoreSnooze
  shouldSchedule: boolean
} {
  const canInstall =
    options.channel === 'mac' &&
    options.canInstall !== false &&
    !!options.source?.download &&
    !!options.restart
  const mode = resolveInitialMode(
    options.channel,
    canInstall,
    options.preferences?.mode,
    options.preferences?.automatic
  )
  const state = createInitialReleaseState(
    options.channel,
    options.current,
    options.initialStatus,
    canInstall,
    mode,
    options.storeProductId,
    !!options.store?.check,
    options.failure
  )
  const diagnostic: DiagnosticRecord = options.failure
    ? {
        attempt: 0,
        stage: options.initialStatus === 'uncertain' ? 'handoff' : 'startup',
        reason: options.failure
      }
    : { attempt: 0 }
  if (options.channel === 'store') {
    return {
      state,
      diagnostic,
      rateLimitedUntil: 0,
      storeSnooze: options.preferences?.storeSnooze,
      shouldSchedule: !!options.store?.check
    }
  }
  if (options.preferences && (options.channel === 'mac' || options.channel === 'nsis')) {
    const rateLimitedUntil = options.preferences.retryAt
    if (rateLimitedUntil > Date.now()) {
      state.retryAfterAt = rateLimitedUntil
    }
    return {
      state,
      diagnostic,
      rateLimitedUntil,
      snooze: options.preferences.snooze,
      shouldSchedule: true
    }
  }
  return { state, diagnostic, rateLimitedUntil: 0, shouldSchedule: false }
}
