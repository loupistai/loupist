import { randomUUID } from 'node:crypto'
import {
  onUnsettledNativeAttemptSettled,
  type DownloadedUpdate
} from '../mac-install/consent-staging'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import type {
  InterruptItem,
  LoupistUpdateBlocker,
  LoupistUpdateState
} from '../../../shared/loupist/updates'
import type { UpdateDiagnosticStage } from '../../../shared/loupist/update-details'
import type { Release } from '../../loupist/updates/release'
import type { ReleaseSessionOptions, ReviewInterruptions } from './release-source'
import { applyStageDiagnostic, type DiagnosticRecord } from './release-check-policy'

export type SessionActionContext = {
  options: ReleaseSessionOptions
  diagnostic: DiagnosticRecord
  getState: () => LoupistUpdateState
  setState: (state: LoupistUpdateState) => void
  getPending: () => Release | null
  getDownloaded: () => DownloadedUpdate | null
  setDownloaded: (artifact: DownloadedUpdate | null) => void
  clearArmed: () => void
  bumpRevision: () => void
  setStatus: (
    status: LoupistUpdateState['status'],
    dismissed?: boolean,
    failure?: LoupistUpdateState['failure'],
    extra?: Partial<LoupistUpdateState>
  ) => LoupistUpdateState
  abortActiveCheck: () => void
  checkNow: (channel: 'mac' | 'nsis') => Promise<LoupistUpdateState>
  reconcileIfUncertain: () => Promise<LoupistUpdateState>
  nextDownloadGeneration: () => number
  getDownloadGeneration: () => number
  setDownloadAbort: (controller: AbortController | undefined) => void
  setAnswer: (answer: ((approved: boolean) => void) | undefined) => void
}

export async function runSessionReview(
  ctx: SessionActionContext,
  items: InterruptItem[],
  version?: string
): Promise<boolean> {
  const answer = Promise.withResolvers<boolean>()
  ctx.setAnswer(answer.resolve)
  const state = ctx.getState()
  ctx.setState({
    ...state,
    review: {
      items: items.map((item) => ({ ...item, id: randomUUID() })),
      token: randomUUID(),
      version
    }
  })
  ctx.options.publish(ctx.getState())
  const timer = setTimeout(() => answer.resolve(false), 5 * 60_000)
  let approved = false
  try {
    approved = await answer.promise
    return approved
  } finally {
    clearTimeout(timer)
    ctx.setAnswer(undefined)
    ctx.setState({ ...ctx.getState(), review: undefined })
    if (approved) {
      ctx.options.publish(ctx.getState())
    } else {
      ctx.setStatus('ready')
    }
  }
}

export function handleSessionInstallError(
  ctx: SessionActionContext,
  error: unknown
): LoupistUpdateState {
  const code = error instanceof LifecycleError ? error.code : 'unexpected'
  if (code === 'uncertain' || code === 'artifact') {
    const previous = ctx.getDownloaded()
    previous?.dispose?.()
    ctx.setDownloaded(null)
    ctx.clearArmed()
    void ctx.options.source?.clearCachedMacUpdate?.().catch(() => undefined)
    const next = ctx.setStatus(code === 'uncertain' ? 'uncertain' : 'available', false, code)
    if (code === 'uncertain' && previous?.native) {
      onUnsettledNativeAttemptSettled(previous.native, () => {
        void ctx.reconcileIfUncertain()
      })
    }
    return next
  }
  return ctx.setStatus('ready', false, code)
}

export async function runSessionDownload(
  ctx: SessionActionContext,
  targetVersion: string
): Promise<LoupistUpdateState> {
  const state = ctx.getState()
  const pending = ctx.getPending()
  const source = ctx.options.source
  if (
    state.channel !== 'mac' ||
    !state.canInstall ||
    !pending?.mac ||
    !source?.download ||
    !ctx.options.restart ||
    state.status !== 'available' ||
    pending.version !== targetVersion
  ) {
    return state
  }
  ctx.abortActiveCheck()
  ctx.bumpRevision()
  const targetDigest = pending.mac.sha256
  const targetAssets = { ...pending.mac }
  const generation = ctx.nextDownloadGeneration()
  const controller = new AbortController()
  ctx.setDownloadAbort(controller)
  ctx.diagnostic.stage = 'download'
  ctx.diagnostic.reason = undefined
  ctx.setStatus('downloading')
  try {
    const artifact = await source.download(
      targetVersion,
      targetAssets,
      ({ percent, transferred, total, bytesPerSecond }) => {
        const current = ctx.getState()
        if (
          generation !== ctx.getDownloadGeneration() ||
          current.status !== 'downloading' ||
          current.version !== targetVersion ||
          !Number.isFinite(percent)
        ) {
          return
        }
        ctx.setState({
          ...current,
          progress: {
            percent: Math.min(100, Math.max(0, percent)),
            transferred,
            total,
            bytesPerSecond
          }
        })
        ctx.options.publish(ctx.getState())
      },
      { signal: controller.signal }
    )
    const versionMismatch = artifact.version !== undefined && artifact.version !== targetVersion
    const digestMismatch = artifact.digest !== undefined && artifact.digest !== targetDigest
    if (
      controller.signal.aborted ||
      generation !== ctx.getDownloadGeneration() ||
      ctx.getState().status !== 'downloading' ||
      ctx.getPending()?.version !== targetVersion ||
      ctx.getPending()?.mac?.sha256 !== targetDigest ||
      versionMismatch ||
      digestMismatch
    ) {
      artifact.dispose?.()
      if (controller.signal.aborted || generation !== ctx.getDownloadGeneration()) {
        return ctx.getState()
      }
      ctx.setDownloaded(null)
      ctx.setStatus('available', false, 'artifact')
      void ctx.checkNow('mac')
      return ctx.getState()
    }
    ctx.bumpRevision()
    ctx.setDownloaded(artifact)
    return ctx.setStatus('ready')
  } catch (error) {
    if (controller.signal.aborted || generation !== ctx.getDownloadGeneration()) {
      return ctx.getState()
    }
    return ctx.setStatus(
      'available',
      false,
      error instanceof LifecycleError ? error.code : 'download'
    )
  } finally {
    ctx.setDownloadAbort(undefined)
  }
}

export async function runSessionRestart(
  ctx: SessionActionContext,
  installOnQuit: boolean
): Promise<LoupistUpdateState> {
  const pending = ctx.getPending()
  const downloaded = ctx.getDownloaded()
  if (!pending?.mac || !downloaded || !ctx.options.restart) {
    return ctx.getState()
  }
  const expectedVersion = pending.version
  const expectedDigest = pending.mac.sha256
  if (
    (downloaded.version !== undefined && downloaded.version !== expectedVersion) ||
    (downloaded.digest !== undefined && downloaded.digest !== expectedDigest)
  ) {
    downloaded.dispose?.()
    ctx.setDownloaded(null)
    ctx.clearArmed()
    void ctx.options.source?.clearCachedMacUpdate?.().catch(() => undefined)
    ctx.setStatus('available', false, 'artifact')
    void ctx.checkNow('mac')
    return ctx.getState()
  }
  ctx.abortActiveCheck()
  ctx.bumpRevision()
  ctx.clearArmed()
  ctx.diagnostic.attempt++
  ctx.setStatus('restarting')
  const reviewHandler: ReviewInterruptions = installOnQuit
    ? async () => {
        ctx.setStatus('ready')
        return false
      }
    : (items) => runSessionReview(ctx, items, expectedVersion)
  try {
    await ctx.options.restart(
      downloaded,
      reviewHandler,
      { version: expectedVersion, digest: expectedDigest },
      {
        installOnQuit,
        onBlockers: (blockers: readonly LoupistUpdateBlocker[] | undefined) => {
          ctx.setState({ ...ctx.getState(), blockers })
        },
        onStage: (info: {
          stage: UpdateDiagnosticStage
          reason?: string
          errno?: string
          submitted?: boolean
          blockerKinds?: readonly LoupistUpdateBlocker['kind'][]
        }) => applyStageDiagnostic(ctx.diagnostic, info)
      }
    )
  } catch (error) {
    return handleSessionInstallError(ctx, error)
  }
  return ctx.getState()
}
