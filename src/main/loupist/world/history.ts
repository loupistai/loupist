import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { WorldEdit, WorldRevision } from '../../../shared/world-editor'
import { key, requireThat } from '../contract'
import { resolution } from '../knowledge-boundary'
import { proposalTrace, describeProposal, sourceRevision, type Trace } from './proposal'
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

type Head = z.infer<typeof header>
type Save = Extract<WorldEdit, { op: 'save' }>
export type Reservation = { requestId: string; fingerprint: string }
export type Change = z.infer<typeof format>['changes'][number] & {
  chatAuthored?: true
  legacyPrivate?: true
  promoted?: true
}

const format = lazyZodSchema(() => {
  const hash = z.string().regex(/^[a-f0-9]{64}$/)
  return z.strictObject({
    schema: z.literal(1),
    destination: hash,
    config: header,
    pending: z.array(z.strictObject({ requestId: z.uuidv4(), fingerprint: hash })).max(64),
    changes: z
      .array(
        z.strictObject({
          author: hash,
          recordedAt: z.iso.datetime(),
          edit: editSchema,
          pin: captured.optional(),
          importDigest: hash.optional(),
          trace: proposalTrace.optional()
        })
      )
      .max(128),
    checksum: hash
  })
})

export const journalPage = lazyZodSchema(() =>
  z
    .strictObject({
      generation: z.int().positive(),
      seq: z.int().nonnegative(),
      sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
      changes: z
        .array(
          format.shape.changes.element.extend({
            chatAuthored: z.literal(true).optional(),
            legacyPrivate: z.literal(true).optional(),
            promoted: z.literal(true).optional()
          })
        )
        .max(16),
      pending: format.shape.pending,
      origins: z
        .array(z.array(z.enum(['clean', 'third_party_text', 'custom_connection'])).min(1))
        .max(16)
    })
    .nullable()
)

const payload = lazyZodSchema(() => format.omit({ checksum: true }))

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

export function encode(
  destination: string,
  config: Head,
  changes: Change[],
  pending: Reservation[]
) {
  const body = payload.parse({ schema: 1, destination, config, pending, changes })
  return Buffer.from(JSON.stringify({ ...body, checksum: digest(JSON.stringify(body)) }))
}

export function decode(
  bytes: Buffer | undefined,
  destination: string,
  config: Head
): { changes: Change[]; pending: Reservation[] } {
  if (!bytes) {
    return { changes: [], pending: [] }
  }
  const stored = format.parse(JSON.parse(bytes.toString('utf8')))
  requireThat(
    stored.destination === destination &&
      same(stored.config, config) &&
      bytes.equals(encode(destination, config, stored.changes, stored.pending)),
    'unsupported'
  )
  const ids = new Set(stored.pending.map(({ requestId }) => requestId))
  requireThat(
    ids.size === stored.pending.length &&
      !stored.changes.some(({ edit }) => ids.has(edit.requestId)) &&
      (stored.changes.length || stored.pending.length),
    'invalid'
  )
  return stored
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

type RecordHead = {
  root: string
  revision: WorldRevision
  importDigest?: string
}
export function replay(destination: string, author: string, changes: Change[]) {
  const records = new Map<string, RecordHead>()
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
      included.revision.available = false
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
      prior.revision.current = false
    }
    const revision = {
      revisionId,
      recordedAt,
      current: true,
      available,
      source,
      title,
      ...(edit.url && { url: edit.url }),
      ...(edit.publisher && { publisher: edit.publisher }),
      ...(change.chatAuthored && { chatAuthored: change.chatAuthored }),
      ...(change.promoted && { promoted: change.promoted }),
      ...(change.legacyPrivate && { legacyPrivate: change.legacyPrivate }),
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
    }
  }
  changes.forEach(apply)
  return { check, checkTrace, apply, receipts, records }
}
