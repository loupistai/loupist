import { worldSourceUrl } from './public-source-url'
import { entityRef } from './lens-wiki'
import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type { KnowledgeRequest } from '../rpc-contract/loupist-params'

// The desktop draw budget is independent of how much a query can return.
export const WORLD_CANVAS_MAX_NODES = 500
export const WORLD_CANVAS_MAX_EDGES = 500
export const WORLD_CANVAS_PAGE_MAX_NODES = 2000
export const WORLD_CANVAS_PAGE_MAX_EDGES = 4000

export type WorldQuery = Pick<
  Extract<KnowledgeRequest, { action: 'world' }>,
  | 'query'
  | 'from'
  | 'to'
  | 'communityId'
  | 'viewMode'
  | 'canvasLimit'
  | 'asOf'
  | 'validAt'
  | 'limit'
  | 'cursor'
  | 'generation'
  | 'hops'
> & { mode: 'search' | 'neighborhood' | 'ppr' | 'paths' | 'compare' }

export const worldPage = lazyZodSchema(() => {
  const hash = z.string().regex(/^[0-9a-f]{64}$/)
  const count = z.int().nonnegative()
  const rank = z.literal([10, 15, 20, 30, 40, 50])
  const originTaintJson = z
    .array(z.enum(['clean', 'third_party_text', 'custom_connection', 'chat_authored']))
    .min(1)
  const ref = z.strictObject({ revisionId: hash, recordedAt: z.iso.datetime() })
  const citation = z.strictObject({
    revisionId: hash,
    byteStart: count,
    byteEnd: count,
    selectedDigest: hash,
    cell: z
      .strictObject({
        sourceDigest: hash,
        byteStart: count,
        byteEnd: count,
        row: count,
        pointer: z.string(),
        subjectName: z.string().optional(),
        rawUnit: z.string().optional(),
        label: z.string().optional(),
        instrument: z.string().optional(),
        shareClass: z.string().nullable().optional()
      })
      .optional()
  })
  const summary = {
    id: z.string(),
    label: z.string(),
    contestedCount: count,
    evidenceCount: count,
    authorityRanks: z.array(rank).min(1),
    allCited: z.literal(true).optional(),
    originTaintJson,
    citations: z.array(citation).min(1).max(4)
  }
  const entity = { ...summary, communityId: z.string() }
  const node = z.discriminatedUnion('kind', [
    z.strictObject({ ...entity, kind: z.literal('entity'), degree: count }),
    z.strictObject({
      ...entity,
      kind: z.literal('supernode'),
      memberCount: z.int().min(2),
      topLabels: z.array(z.string()).max(3)
    })
  ])
  const edge = z.strictObject({
    ...summary,
    kind: z.enum(['relation', 'meta']),
    from: z.string(),
    to: z.string()
  })
  const observation = z.strictObject({
    version: z.literal(1),
    complete: z.boolean(),
    measurement: z.strictObject({
      assetId: z.string(),
      metric: z.string(),
      unit: z.string(),
      basis: z.string(),
      measurementScope: z.string(),
      startUs: z.int(),
      endUs: z.int(),
      denomination: z.union([z.literal('nonMonetary'), z.strictObject({ currency: z.string() })])
    }),
    value: z.strictObject({ value: z.string(), scale: count })
  })
  const hit = ref.extend({
    canReview: z.literal(true).optional(),
    promoted: z.literal(true).optional(),
    citation,
    identifiers: entityRef.shape.identifiers,
    fromId: hash,
    toId: hash.nullable(),
    from: z.string(),
    relation: z.string(),
    to: z.string(),
    title: z.string(),
    url: worldSourceUrl.optional(),
    rawRow: z
      .array(z.strictObject({ name: z.string(), value: z.string() }))
      .max(128)
      .optional(),
    excerpt: z.string(),
    contested: z.boolean(),
    historical: z.boolean(),
    authorityRank: rank,
    originTaintJson,
    score: z.number(),
    bm25: z.tuple([z.number().nullable(), z.number().nullable()]).optional(),
    observation: observation.nullable()
  })
  return z.strictObject({
    timeBasis: z.literal('recorded_at').optional(),
    generation: count,
    entityCount: count,
    cursor: count.nullable(),
    truncated: z.boolean(),
    // Overview nodes can end before their evidence does.
    canvas: z.strictObject({ cursor: count.nullable(), truncated: z.boolean() }).optional(),
    collapsed: z.boolean(),
    restrictedRefs: z.array(ref).max(500),
    hits: z.array(hit).max(500),
    nodes: z.array(node).max(WORLD_CANVAS_PAGE_MAX_NODES),
    edges: z.array(edge).max(WORLD_CANVAS_PAGE_MAX_EDGES),
    sharedNeighbors: z.array(hash),
    sharedRelations: z.array(z.string()),
    alignedMetrics: z.array(z.strictObject({ left: hash, right: hash }))
  })
})
export type WorldPage = z.infer<typeof worldPage>
export type WorldNode = WorldPage['nodes'][number]
export type WorldEdge = WorldPage['edges'][number]
export type WorldHit = WorldPage['hits'][number]
