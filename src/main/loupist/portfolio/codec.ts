import { z } from 'zod'
import {
  maxPortfolioPositions,
  persistedPortfolioFrame,
  position
} from '../../../shared/rpc-contract/loupist-params'

function buildSchemas() {
  const count = z.int().nonnegative()
  const id = z.string().min(1)
  const mode = z.enum(['live', 'paper'])
  const positions = position.array().max(maxPortfolioPositions)
  const bookHead = z.strictObject({
    book: id,
    name: id,
    mode,
    revision: count,
    observedUs: count,
    committedUs: count.optional(),
    stream: z.string(),
    seq: count,
    stale: z.boolean(),
    deleted: z.boolean().optional(),
    undoRevision: count.optional()
  })
  const commit = bookHead.extend({
    requestId: id,
    action: z.enum(['create', 'rename', 'delete', 'undo', 'snapshot', 'delta', 'legacy']),
    upserts: count,
    removed: count,
    revertedRevision: count.optional()
  })
  const delta = z.strictObject({ drop: id.array(), restore: z.tuple([count, position]).array() })
  const prior = bookHead.extend({ change: commit.optional() })
  const beforeBook = z.union([prior.extend({ positions }), prior.extend({ delta })])

  const legacyFields = { name: id.optional(), mode: mode.optional() }
  const legacyHead = bookHead.extend(legacyFields)
  const legacyPrior = legacyHead.extend({ change: commit.extend(legacyFields).optional() })
  const legacyBefore = z.union([legacyPrior.extend({ positions }), legacyPrior.extend({ delta })])

  const proposal = z.strictObject({
    id,
    frame: persistedPortfolioFrame,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    before: positions,
    after: positions,
    expires: count,
    undo: z.boolean().optional(),
    supersededBy: count.optional(),
    reason: z.literal('book_advanced').optional()
  })
  const savedReceipt = z.strictObject({
    requestId: id,
    revision: count,
    cursor: count,
    objectRef: id,
    originalBook: id.optional(),
    mode: mode.optional(),
    status: z.enum([
      'committed',
      'proposed',
      'discarded',
      'approval_required',
      'resnapshot_required'
    ]),
    committedUs: count.optional(),
    reason: z
      .enum([
        'initial_snapshot_required',
        'stream_mismatch',
        'sequence_gap',
        'stale_book',
        'timestamp_regression'
      ])
      .optional(),
    currentRevision: count.optional(),
    currentStream: z.string().optional(),
    currentSeq: count.optional(),
    expectedKind: z.literal('snapshot').optional(),
    proposalId: id.optional(),
    proposalStatus: z.enum(['pending', 'superseded', 'closed']).optional()
  })

  return { bookHead, commit, beforeBook, legacyHead, legacyBefore, proposal, savedReceipt }
}

let schemas: ReturnType<typeof buildSchemas> | undefined
export function portfolioSchemas() {
  return (schemas ??= buildSchemas())
}
