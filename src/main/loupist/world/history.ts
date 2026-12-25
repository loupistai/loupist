import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { WorldEdit, WorldRevision } from '../../../shared/world-editor'
import { key, requireThat } from '../contract'
import { resolution } from '../knowledge-boundary'
import { proposalTrace, describeProposal, sourceRevision, type Trace } from './proposal'
import { normalize } from '../../../shared/loupist/world-fields'
import { editSchema } from './validation'

export const header = lazyZodSchema(() => {
  const revision = z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/)
    .refine((v) => /^[0-9]{1,20}$/.test(v) && BigInt(v) <= 9223372036854775807n)
  return z.strictObject({ scopeEpoch: revision, configRevision: revision })
})
const captured = lazyZodSchema(() =>
  resolution.shape.document.options[1].shape.pins.element
    .extend({
      binding: z.string().regex(/^[a-f0-9]{64}$/),
      grantEpoch: header.shape.scopeEpoch
    })
    .refine(({ selection }) => selection.start < selection.end && selection.end <= 256 * 1024)
)
export type PassagePin = z.infer<typeof captured>

type Save = Extract<WorldEdit, { op: 'save' }>
export const journalEntry = lazyZodSchema(() => {
  const hash = z.string().regex(/^[a-f0-9]{64}$/)
  return z.strictObject({
    author: hash,
    recordedAt: z.iso.datetime(),
    edit: editSchema,
    pin: captured.optional(),
    importDigest: hash.optional(),
    trace: proposalTrace.optional()
  })
})
export const reservations = lazyZodSchema(() =>
  z
    .array(
      z.strictObject({ requestId: z.uuidv4(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
    )
    .max(64)
)
export type Change = NonNullable<z.infer<typeof journalPage>>['changes'][number]

export const journalPage = lazyZodSchema(() =>
  z
    .strictObject({
      generation: z.int().positive(),
      seq: z.int().nonnegative(),
      sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
      changes: z
        .array(
          journalEntry.extend({
            audience: z.enum(['public', 'desktop', 'project']).optional(),
            canReview: z.literal(true).optional(),
            promoted: z.literal(true).optional()
          })
        )
        .max(512),
      pending: reservations,
      origins: z
        .array(z.array(z.enum(['clean', 'third_party_text', 'custom_connection'])).min(1))
        .max(512)
    })
    .nullable()
)

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

export function evidence(destination: string, edit: Save, trace?: Trace) {
  const { source, start, end } = edit
  const revision = trace
    ? key('world.reviewed.revision', destination, edit, trace)
    : key('world.revision', destination, edit)
  const sourceId = key('world.source', revision)
  const selection = {
    start: Buffer.byteLength(source.slice(0, start)),
    end: Buffer.byteLength(source.slice(0, end))
  }
  return {
    object: { sourceId, objectId: key('world.object', revision), revision, representation: 'text' },
    routeId: ['world', sourceId, selection.start, selection.end].join('.'),
    selection,
    digest: digest(source),
    selectedDigest: digest(source.slice(start, end))
  }
}

export function edgeKey({ from, relation, to }: Pick<Save, 'from' | 'relation' | 'to'>) {
  return JSON.stringify([from, relation, to].map(normalize))
}

type RecordHead = {
  root: string
  revision: WorldRevision
  importDigest?: string
}
export function replay(destination: string, author: string, changes: Change[]) {
  const records = new Map<string, RecordHead>()
  const edges = new Map<string, Set<RecordHead>>()
  function unindex(row: RecordHead) {
    const id = edgeKey(row.revision)
    const rows = edges.get(id)
    rows?.delete(row)
    if (!rows?.size) {
      edges.delete(id)
    }
  }
  function candidates(edit: Save) {
    return edges.get(edgeKey(edit)) ?? []
  }
  const latest = new Map<string, RecordHead>()
  const visible = new Map<string, RecordHead>()
  const receipts = new Map<
    string,
    { edit: WorldEdit; revisionId: string; proposalId?: string; importDigest?: string }
  >()
  const proposals = new Set<string>()
  const runs = new Set<string>()

  function check(edit: WorldEdit) {
    requireThat(!receipts.has(edit.requestId), 'conflict')
    if (edit.op === 'remove') {
      const current = records.get(edit.revisionId)
      requireThat(current?.revision.available, 'stale')
      return current.root
    }
    if (edit.previousRevisionId) {
      const prior = records.get(edit.previousRevisionId)
      requireThat(prior?.revision.current, 'stale')
      return prior.root
    }
    return key('world.lineage', destination, edit.requestId)
  }

  function checkTrace(trace: Trace, edit: Save) {
    requireThat(
      trace.sourceRevision === sourceRevision(edit) &&
        !proposals.has(trace.proposalId) &&
        !runs.has(trace.runId),
      'invalid'
    )
  }

  function apply(change: Change) {
    const { edit, pin, recordedAt, trace, importDigest } = change
    const root = check(edit)
    requireThat(change.author === author, 'denied')
    const included = visible.get(root)
    if (edit.op === 'remove') {
      requireThat(!pin && !trace && included, 'invalid')
      unindex(included)
      included.revision.available = false
      delete included.revision.canReview
      visible.delete(root)
      receipts.set(edit.requestId, { edit, revisionId: edit.revisionId })
      return
    }
    if (trace) {
      checkTrace(trace, edit)
      proposals.add(trace.proposalId)
      runs.add(trace.runId)
    }
    requireThat(pin, 'invalid')
    const { binding, grantEpoch, ...projection } = pin
    requireThat(
      binding && grantEpoch && same(projection, evidence(destination, edit, trace)),
      'invalid'
    )
    const revisionId = pin.object.revision
    const { source, title, start, end, from, relation, to, available, previousRevisionId } = edit
    const prior = latest.get(root)
    if (prior) {
      unindex(prior)
      prior.revision.current = false
      delete prior.revision.canReview
    }
    const revision: WorldRevision = {
      revisionId,
      recordedAt,
      current: true,
      available,
      source,
      title,
      ...(edit.url && { url: edit.url }),
      ...(edit.publisher && { publisher: edit.publisher }),
      ...(change.audience && { audience: change.audience }),
      ...(change.promoted && { promoted: change.promoted }),
      ...(change.canReview && { canReview: change.canReview }),
      start,
      end,
      from,
      relation,
      to,
      ...(trace ? { proposal: describeProposal(trace, edit) } : {}),
      ...(previousRevisionId ? { previousRevisionId } : {})
    }
    const row = { root, revision, importDigest }
    records.set(revisionId, row)
    latest.set(root, row)
    const proposalId = trace?.proposalId
    receipts.set(edit.requestId, { edit, revisionId, proposalId, importDigest })
    if (available) {
      if (included) {
        included.revision.available = false
      }
      visible.set(root, row)
      const id = edgeKey(edit)
      const rows = edges.get(id) ?? new Set<RecordHead>()
      rows.add(row)
      edges.set(id, rows)
    }
  }
  changes.forEach(apply)
  return {
    check,
    checkTrace,
    apply,
    receipts,
    records,
    structuredRevisions: () =>
      Array.from(records.values())
        .filter((r) => r.importDigest)
        .map((r) => r.revision.revisionId),
    candidates,
    hasContent: () => edges.size > 0
  }
}
