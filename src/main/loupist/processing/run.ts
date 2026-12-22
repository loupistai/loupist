import { waitForPromiseWithSignal } from '../../../shared/concurrency/abort-signal-reason'
import type {
  WorldProcessingRequest,
  WorldProcessingResult,
  WorldProcessingState
} from '../../../shared/world-processing'
import { requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { type Capability, selection, hasChoice, processingState } from './selection'
import type { binding } from './binding'
import { extractionTimeoutMs, processingDigest, processingRevision } from './contract'
import type { Background, Extraction } from './extraction-queue'
import type { ProcessingSnapshot } from './settings'

export type ExtractionPlan<T> = {
  preview: string
  background?: Background
  admissionRoute?: NonNullable<ProcessingSnapshot['preference']>['route']
  windows?: number
  prompt(runId: string, index: number): string
  parse(
    runId: string,
    text: string,
    signal: AbortSignal,
    index: number
  ): { draft: T; resultHash: string } | undefined
  beforeSend?: () => Promise<void>
  commit?: (draft: T, state: WorldProcessingState, check: () => void) => Promise<void>
}

export type CatalogRead = 'saved' | 'refresh' | 'selected'
export type Resolve = (
  context: WorldContext,
  snapshot: Pick<ProcessingSnapshot, 'preference' | 'backgroundGrant'>,
  mode: CatalogRead
) => Promise<Capability>

export async function runExtraction<T>(
  context: WorldContext,
  bound: ReturnType<typeof binding>,
  resolve: Resolve,
  request: WorldProcessingRequest,
  plan: ExtractionPlan<T>,
  { requestId, runId, lifetime, stop, background }: Extraction,
  beginCommit: () => void
): Promise<WorldProcessingResult<T>> {
  const snapshot = await bound.access()
  lifetime.throwIfAborted()
  requireThat(!background || snapshot.backgroundGrant, 'unavailable')
  const resolveSelected = () => resolve(context, snapshot, 'selected')
  const capability = await waitForPromiseWithSignal(resolveSelected(), lifetime)
  const { revision } = snapshot
  const { preference, stamp } = selection(snapshot, capability)
  const grant = AbortSignal.any([lifetime, ...(capability.signal ? [capability.signal] : [])])
  let signal = grant
  function check() {
    bound.check()
    signal.throwIfAborted()
    capability.check?.()
  }
  const current = async () => {
    check()
    const latest = await bound.access({ op: 'read', runId })
    const now = await resolveSelected()
    check()
    requireThat(
      latest.revision === revision &&
        latest.selected?.runId === runId &&
        selection(latest, now).stamp === stamp &&
        !now.reason &&
        hasChoice(now.choices, preference?.route ?? null),
      'stale'
    )
  }
  check()
  const latestRevision = processingRevision(snapshot, stamp)
  requireThat(request.revision === (background ? revision : latestRevision), 'stale')
  request.revision = latestRevision
  requireThat(
    preference &&
      preference.configuration === snapshot.configuration &&
      preference.stamp === stamp &&
      !capability.reason &&
      hasChoice(capability.choices, preference.route),
    'unavailable'
  )
  if (!background) {
    const digest = processingDigest(context.identity, request, preference.route, runId)
    await bound.access({
      op: 'reserve',
      requestId,
      runId,
      digest,
      revision
    })
  }
  let sent = false
  let received = false
  let draft: T | undefined
  let resultHash: string | undefined
  try {
    for (let index = 0; index < (plan.windows ?? 1); index++) {
      signal = AbortSignal.any([grant, AbortSignal.timeout(extractionTimeoutMs)])
      check()
      sent = false
      received = false
      const text = await capability.execute({
        route: preference.route,
        signal,
        prompt: plan.prompt(runId, index),
        async beforeSend() {
          requireThat(!sent, 'conflict')
          await plan.beforeSend?.()
          await current()
          check()
          sent = true
        }
      })
      requireThat(sent, 'unverified')
      await current()
      check()
      received = true
      const parsed = plan.parse(runId, text, signal, index)
      draft = parsed?.draft
      resultHash = parsed?.resultHash
      check()
    }
    signal = grant
    beginCommit()
  } catch {
    bound.check()
    if (!stop.signal.aborted) {
      beginCommit()
    }
    const status = stop.signal.aborted ? 'cancelled' : sent && !received ? 'unknown' : 'failed'
    const final = await bound.access({ op: 'finish', revision, runId, status })
    const refreshed = await resolveSelected()
    const state = processingState(final, refreshed, true)
    if (!sent && !stop.signal.aborted && !refreshed.reason) {
      return { state: { ...state, status: 'unavailable', reason: 'host' } }
    }
    return { state }
  }
  if (draft === undefined) {
    const done = await bound.access({ op: 'finish', revision, runId, status: 'no_evidence' })
    return { state: processingState(done, capability, true) }
  }
  if (background) {
    await current()
    check()
    await plan.commit?.(draft, processingState(snapshot, capability, true), check)
  }
  const completed = await bound.access({
    op: 'finish',
    revision,
    runId,
    status: 'completed',
    proposal: resultHash
  })
  const state = processingState(completed, capability, true)
  if (!background) {
    await current()
    check()
    await plan.commit?.(draft, state, check)
  }
  return { state, draft }
}
