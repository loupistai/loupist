import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { pageId, citationId } from './lens-id'
import { entityRef } from './lens-wiki'
export { pageId, citationId } from './lens-id'

const kinds = ['entity', 'theme', 'thesis', 'method', 'comparison', 'note'] as const
const authors = ['user', 'agent', 'legacy', 'import'] as const

function label(limit: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((s) => s.isWellFormed() && !/\p{Cc}/u.test(s))
}

function utf8(limit: number) {
  return z
    .string()
    .max(limit)
    .refine(
      (s) => !s.includes('\0') && s.isWellFormed() && new TextEncoder().encode(s).length <= limit
    )
}

export const pageDraft = lazyZodSchema(() => {
  const names = z.array(label(256)).max(64).default([])
  return z
    .strictObject({
      id: pageId,
      kind: z.enum(kinds),
      title: label(512),
      body: utf8(512 * 1024),
      aliases: names,
      tags: names,
      entities: z.array(entityRef).max(512).default([]),
      peers: z.array(entityRef).max(512).default([])
    })
    .refine((page) => page.id.startsWith(`${page.kind}/`))
})

export const lensPage = lazyZodSchema(() =>
  pageDraft.safeExtend({
    revision: z.int().positive(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.enum(authors),
    archived: z.boolean(),
    restricted: z.boolean()
  })
)

export const citationSnapshot = lazyZodSchema(() =>
  z.strictObject({
    id: citationId,
    pageIds: z.array(pageId).min(1).max(128),
    title: label(512),
    sourceType: z.enum([
      'filing',
      'report',
      'transcript',
      'dataset',
      'article',
      'note',
      'chat',
      'other',
      'wiki',
      'method'
    ]),
    publisher: label(256).optional(),
    url: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .optional(),
    publishedAt: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
    capturedAt: z.iso.datetime(),
    quote: utf8(16 * 1024).refine((s) => s.trim().length > 0),
    origin: z.enum(['user', 'external_source', 'imported_bundle', 'legacy'])
  })
)

const prediction = lazyZodSchema(() => {
  const instant = z.iso.datetime({ offset: true })
  const target = label(256)
  const distinct = (rows: { target: string }[]) =>
    new Set(rows.map((row) => row.target)).size === rows.length
  return z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('forecast'),
      cutoff: instant,
      dueAt: instant,
      estimates: z
        .array(z.strictObject({ target, probability: z.number().min(0).max(1) }))
        .min(1)
        .max(32)
        .refine(distinct)
    }),
    z.strictObject({
      kind: z.literal('review'),
      forecastId: citationId,
      replaces: citationId.optional(),
      observedAt: instant,
      outcomes: z
        .array(z.strictObject({ target, occurred: z.boolean() }))
        .min(1)
        .max(32)
        .refine(distinct),
      hypothesis: label(512).nullable(),
      lesson: label(512).optional()
    })
  ])
})

export const evolutionEntry = lazyZodSchema(() =>
  z.strictObject({
    id: citationId,
    pageId,
    recordedAt: z.iso.datetime(),
    author: z.enum(authors),
    summary: utf8(2048),
    // Automatic revision entries can reference the entire 128 KiB page.
    citationIds: z.array(citationId).max(32768),
    revision: z.int().positive(),
    merged: z.boolean().optional(),
    prediction: prediction.optional()
  })
)

export const lensSuggestion = lazyZodSchema(() =>
  z.strictObject({
    id: citationId,
    pageId,
    kind: z
      .enum([
        'structural',
        'qualitative',
        'conflict',
        'world_distillation',
        'contradiction_review',
        'stale_refresh',
        'split_proposal',
        'duplicate_merge'
      ])
      .optional(),
    rationale: utf8(2048).optional(),
    vetoKey: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    baseRevision: z.int().positive(),
    headRevision: z.int().positive(),
    createdAt: z.iso.datetime(),
    draft: pageDraft,
    citations: z.array(citationSnapshot).max(128),
    summary: utf8(2048)
  })
)

export const lensRules = lazyZodSchema(() =>
  z.strictObject({
    body: utf8(128 * 1024),
    enabled: z.boolean(),
    revision: z.int().nonnegative()
  })
)

export type PageDraft = z.infer<typeof pageDraft>
export type LensPage = z.infer<typeof lensPage>
export type CitationSnapshot = z.infer<typeof citationSnapshot>
export type EvolutionEntry = z.infer<typeof evolutionEntry>
export type LensSuggestion = z.infer<typeof lensSuggestion>
export type LensRules = z.infer<typeof lensRules>
