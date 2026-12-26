import { z } from 'zod'
import { AGENT_EFFORT_LEVEL } from '../agent-launch/choices/agent-effort-level'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { portfolioContracts } from '../portfolio/contracts'
import { lensRequest } from '../loupist/lens-request'
import { WORLD_CANVAS_PAGE_MAX_NODES } from '../loupist/world-query'

export const CHAT_KNOWLEDGE_DISABLED_ERROR = 'Knowledge is turned off for this chat.'

const id = lazyZodSchema(() => z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/))
const text = lazyZodSchema(() =>
  z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((s) => s.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(s))
)
export const position = lazyZodSchema(() => {
  const { decimal, valuation, currency, quote } = portfolioContracts()
  return z
    .strictObject({
      positionId: text,
      name: text,
      unit: text,
      quantity: decimal,
      assetId: text.nullish().default(null),
      market: text.nullish().default(null),
      currency: currency.optional().default(null),
      isCash: z.boolean().default(false),
      valuation: valuation.nullish().default(null),
      costBasis: valuation.nullish().default(null),
      unrealizedPnl: valuation.nullish().default(null),
      quote: quote.optional()
    })
    .refine((row) => !row.isCash || !!row.currency)
})
export const maxPortfolioPositions = 16_384
export const maxPortfolioFrameBytes = 8 * 1024 * 1024
export const persistedPortfolioFrame = lazyZodSchema(() => {
  const header = {
    schema: z.literal('portfolio.v1'),
    book: id,
    stream: id,
    seq: z.int().positive(),
    baseRevision: z.int().nonnegative(),
    observedUs: z.int().nonnegative()
  }
  const rows = z.array(position).max(maxPortfolioPositions)
  return z
    .discriminatedUnion('kind', [
      z.strictObject({
        ...header,
        kind: z.literal('snapshot'),
        complete: z.literal(true),
        holdings: rows
      }),
      z.strictObject({
        ...header,
        kind: z.literal('delta'),
        upserts: rows,
        removed: z.array(text).max(maxPortfolioPositions)
      })
    ])
    .refine((frame) => {
      const entries = frame.kind === 'snapshot' ? frame.holdings : frame.upserts
      const keys = entries.map((row) => row.positionId)
      if (frame.kind === 'delta') {
        keys.push(...frame.removed)
      }
      return (
        keys.length <= maxPortfolioPositions &&
        new Set(keys).size === keys.length &&
        entries.every(
          (row) =>
            (row.quote?.observedUs ?? 0) <= frame.observedUs &&
            [row.valuation, row.costBasis, row.unrealizedPnl].every(
              (m) => !m || m.observedUs <= frame.observedUs
            )
        )
      )
    })
})
export const portfolioFrame = lazyZodSchema(() =>
  persistedPortfolioFrame.refine(({ observedUs }) => observedUs <= (Date.now() + 300_000) * 1000, {
    path: ['observedUs'],
    message: 'future_observation'
  })
)
export type Position = z.infer<typeof position>
export type PortfolioFrame = z.infer<typeof portfolioFrame>
const requestFields = () => ({ selector: z.string().min(1).max(4096), requestId: id })
export const PortfolioParams = lazyZodSchema(() => {
  const base = requestFields()
  return z.discriminatedUnion('action', [
    z.strictObject({
      ...base,
      action: z.literal('list'),
      book: id.optional(),
      pending: z.boolean().optional()
    }),
    z.strictObject({
      ...base,
      action: z.enum(['ingest', 'stream']),
      frame: portfolioFrame,
      marksOnly: z.boolean().optional()
    }),
    z.strictObject({ ...base, action: z.literal('propose'), frame: portfolioFrame }),
    z.strictObject({
      ...base,
      action: z.literal('apply'),
      proposalId: z.uuid(),
      expectedRevision: z.int().nonnegative()
    }),
    z.strictObject({ ...base, action: z.literal('discard'), proposalId: z.uuid() }),
    z.strictObject({
      ...base,
      action: z.literal('create'),
      book: id,
      name: text.optional(),
      mode: portfolioContracts().mode
    }),
    z.strictObject({
      ...base,
      action: z.literal('rename'),
      book: id,
      name: text,
      expectedRevision: z.int().positive().optional()
    }),
    z.strictObject({
      ...base,
      action: z.enum(['delete', 'undo']),
      book: id,
      expectedRevision: z.int().positive().optional()
    }),
    z.strictObject({
      ...base,
      action: z.literal('history'),
      book: id,
      limit: z.int().positive().max(100).optional(),
      beforeRevision: z.int().positive().optional()
    }),
    z.strictObject({ ...base, action: z.literal('summary'), book: id.optional() })
  ])
})
export type PortfolioRequest = z.infer<typeof PortfolioParams>
export const worldRequest = lazyZodSchema(() =>
  z.strictObject({
    ...requestFields(),
    action: z.literal('world'),
    recall: z.literal(true).optional(),
    verb: z.enum([
      'list',
      'show',
      'history',
      'graph',
      'search',
      'paths',
      'compare',
      'models',
      'status',
      'configure',
      'propose',
      'apply',
      'discard',
      'extract',
      'cancel',
      'withdraw',
      'signal.add',
      'signal.list',
      'curation.settings',
      'curation.configure',
      'identity.merge',
      'identity.split',
      'identity.undo',
      'identity.list-duplicates',
      'claim.supersede',
      'restore'
    ]),
    ref: id.optional(),
    expectedRevision: z.int().nonnegative().optional(),
    input: z
      .string()
      .min(1)
      .max(512 * 1024)
      .optional(),
    title: text.optional(),
    publisher: text.optional(),
    url: z.string().min(1).max(2048).optional(),
    date: z.iso.date().optional(),
    agent: id.optional(),
    model: text.optional(),
    effort: z.string().regex(AGENT_EFFORT_LEVEL).optional(),
    mode: z.enum(['neighborhood', 'ppr', 'paths', 'compare']).optional(),
    viewMode: z.enum(['all', 'grouped']).optional(),
    canvasLimit: z.int().min(1).max(WORLD_CANVAS_PAGE_MAX_NODES).optional(),
    query: text.optional(),
    from: text.optional(),
    to: text.optional(),
    communityId: z
      .string()
      .regex(/^c-[0-9a-f]{64}$/)
      .optional(),
    audience: z.literal('project').optional(),
    asOf: z.iso.datetime({ offset: true }).optional(),
    validAt: z.iso.datetime({ offset: true }).optional(),
    cursor: z.int().nonnegative().optional(),
    generation: z.int().positive().optional(),
    limit: z.int().min(1).max(500).optional(),
    hops: z.int().min(1).max(8).optional()
  })
)
export const KnowledgeParams = lazyZodSchema(() =>
  z.discriminatedUnion('action', [
    z.strictObject({
      ...requestFields(),
      action: z.literal('ingest'),
      enrich: z.boolean().optional(),
      title: text.optional(),
      publisher: text.optional(),
      url: z.string().min(1).max(2048).optional(),
      input: z
        .string()
        .min(1)
        .max(16 * 1024 * 1024)
        .refine((s) => s.isWellFormed() && new TextEncoder().encode(s).length <= 16 * 1024 * 1024)
    }),
    worldRequest
  ])
)
export type KnowledgeRequest = z.infer<typeof KnowledgeParams>

export const LensParams = lazyZodSchema(() =>
  z.strictObject({
    selector: z.string().min(1).max(4096),
    requestId: id.optional(),
    lens: lensRequest
  })
)
export type LensWorkspaceRequest = z.infer<typeof LensParams>
