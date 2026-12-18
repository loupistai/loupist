import { worldSourceUrl } from '../../../shared/loupist/public-source-url'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { WorldFact, WorldProposal } from '../../../shared/world-editor'
import type { WorldProcessingState } from '../../../shared/world-processing'
import { key, requireThat } from '../contract'
import type { Identity } from '../knowledge-boundary'
import { processingDigest, processingRevision, route, runRequest } from '../processing/contract'
import type { ProcessingSnapshot } from '../processing/settings'
import { label, labels } from '../../../shared/loupist/world-fields'

const digest = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))

export const processingBody = lazyZodSchema(() =>
  z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('state') }),
    z.strictObject({ op: z.literal('configure'), preference: route.nullable(), revision: digest }),
    z.strictObject({ op: z.literal('discard'), proposalId: z.uuidv4() }),
    z.strictObject({ op: z.literal('cancel'), requestId: z.uuidv4() }),
    z.strictObject({
      op: z.literal('run'),
      title: label,
      url: worldSourceUrl.optional(),
      previousRevisionId: digest.optional(),
      request: runRequest
    })
  ])
)

export const proposalTrace = lazyZodSchema(() =>
  z.strictObject({
    proposalId: z.uuidv4(),
    requestId: z.uuidv4(),
    runId: z.uuidv4(),
    revision: digest,
    route,
    labels,
    head: digest,
    sourceRevision: digest
  })
)

export const review = lazyZodSchema(() =>
  z.strictObject({ proposalId: z.uuidv4(), trace: proposalTrace.optional() })
)
export type Review = z.infer<typeof review>
export type Trace = z.infer<typeof proposalTrace>

type Source = Pick<WorldFact, 'title' | 'url' | 'source' | 'start' | 'end'> & {
  previousRevisionId?: string
}

export function sourceRevision({ title, url, source, start, end, previousRevisionId }: Source) {
  const base = key('world.input', title, source, start, end, previousRevisionId ?? null)
  return url ? key('world.input.url', base, url) : base
}

export function parseProposal(text: string) {
  requireThat(Buffer.byteLength(text) <= 2048, 'invalid')
  const input: unknown = JSON.parse(text)
  requireThat(JSON.stringify(input) === text, 'invalid')
  return labels.parse(input)
}

export function describeProposal(proposed: Trace, fact: WorldFact): WorldProposal {
  const { from, relation, to } = proposed.labels
  return {
    ...proposed.route,
    from,
    relation,
    to,
    runId: proposed.runId,
    edited: from !== fact.from || relation !== fact.relation || to !== fact.to
  }
}

export function checkCompletion(state: WorldProcessingState, proposed: Trace) {
  requireThat(
    state.status === 'completed' &&
      state.requestId === proposed.requestId &&
      state.runId === proposed.runId &&
      state.revision === proposed.revision &&
      state.preference?.provider === proposed.route.provider &&
      state.preference.agent === proposed.route.agent &&
      state.preference.option === proposed.route.option &&
      state.preference.model === proposed.route.model &&
      state.preference.effort === proposed.route.effort,
    'stale'
  )
}

export function verifyProposal(
  actor: Identity,
  snapshot: ProcessingSnapshot,
  proposed: Trace,
  fact: Source,
  head: string
) {
  const { preference, selected } = snapshot
  const { requestId, revision, runId } = proposed
  const request = { requestId, revision, source: fact.source, start: fact.start, end: fact.end }
  requireThat(
    proposed.head === head &&
      proposed.sourceRevision === sourceRevision(fact) &&
      preference &&
      preference.configuration === snapshot.configuration &&
      preference.route.provider === proposed.route.provider &&
      preference.route.agent === proposed.route.agent &&
      preference.route.option === proposed.route.option &&
      preference.route.model === proposed.route.model &&
      preference.route.effort === proposed.route.effort &&
      processingRevision(snapshot, preference.stamp) === revision &&
      selected?.status === 'completed' &&
      selected.revision === snapshot.revision &&
      selected.requestId === requestId &&
      selected.runId === runId &&
      selected.digest ===
        (selected.subject
          ? processingDigest(actor, request, proposed.route, runId)
          : key('processing.request', actor, request, proposed.route, runId)) &&
      selected.proposal === key('processing.proposal', proposed.labels),
    'stale'
  )
}
