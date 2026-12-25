import { z } from 'zod'
import { pageDraft, citationSnapshot, lensRules, evolutionEntry } from './lens-page'
import { checkDefinition, entityRef, portableDimension } from './lens-wiki'
import { publicSourceUrl } from './public-source-url'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const lensListLimit = 2000
export const lensHistoryLimit = 50

export const lensRequest = lazyZodSchema(() =>
  z.strictObject({
    action: z.enum([
      'status',
      'list',
      'search',
      'page.show',
      'page.create',
      'page.patch',
      'page.archive',
      'page.merge',
      'page.split',
      'page.undo',
      'tx.undo',
      'lint',
      'backlinks',
      'evolution.add',
      'check.list',
      'check.upsert',
      'check.remove',
      'forecast.history',
      'check.evaluate',
      'compare',
      'rules.get',
      'rules.set',
      'rules.toggle',
      'export',
      'import',
      'world.export',
      'world.import',
      'world.imports',
      'suggestion.list',
      'suggestion.resolve'
    ]),
    id: z.string().min(1).max(96).optional(),
    expectedRevision: z.int().nonnegative().optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    query: z.string().trim().min(1).max(512).optional(),
    kind: z.enum(['entity', 'theme', 'thesis', 'method', 'comparison', 'note']).optional(),
    tag: z.string().max(256).optional(),
    offset: z.int().nonnegative().max(1000000).optional(),
    limit: z.int().min(1).max(lensListLimit).optional(),
    mode: z.enum(['exact', 'latest']).optional(),
    historyRevision: z.int().positive().optional(),
    historyBodies: z.boolean().optional(),
    includeHistory: z.boolean().optional(),
    includeUserNotes: z.boolean().optional(),
    includeRules: z.boolean().optional(),
    bundle: z
      .string()
      .max(64 * 1024 * 1024)
      .optional()
  })
)
export type LensRequest = z.infer<typeof lensRequest>

export const identityFields = lazyZodSchema(() =>
  z.strictObject({
    aliases: pageDraft.shape.aliases.removeDefault().optional(),
    tags: pageDraft.shape.tags.removeDefault().optional(),
    entities: pageDraft.shape.entities.removeDefault().optional(),
    peers: pageDraft.shape.peers.removeDefault().optional()
  })
)

export const citationInput = lazyZodSchema(() =>
  citationSnapshot
    .omit({ pageIds: true, capturedAt: true, origin: true })
    .extend({
      url: publicSourceUrl.optional(),
      sourceType: citationSnapshot.shape.sourceType.exclude(['wiki', 'method'])
    })
    .array()
    .max(128)
)
export const sectionInput = lazyZodSchema(() =>
  z
    .array(
      z
        .strictObject({
          op: z.enum(['replace', 'append', 'remove']),
          heading: z
            .string()
            .max(256)
            .regex(/^[^\r\n]+$/),
          markdown: z
            .string()
            .max(512 * 1024)
            .optional()
        })
        .refine((s) => s.op === 'remove' || !!s.markdown?.trim(), {
          path: ['markdown'],
          error: 'Provide text to append or replace.'
        })
    )
    .min(1)
    .max(64)
)
export const rulesInput = lazyZodSchema(() =>
  z.strictObject({
    markdown: lensRules.shape.body.optional(),
    enabled: z.boolean().optional(),
    expectedRevision: z.int().nonnegative()
  })
)
export const evolutionInput = lazyZodSchema(() =>
  evolutionEntry
    .pick({ summary: true, citationIds: true, prediction: true, revision: true })
    .extend({
      citationIds: evolutionEntry.shape.citationIds.max(128).default([]),
      revision: evolutionEntry.shape.revision.optional()
    })
    .refine((e) => !e.prediction || !!e.revision, {
      path: ['revision'],
      error: 'Provide the current thesis revision.'
    })
)
export const forecastInput = lazyZodSchema(() =>
  z.strictObject({
    asOf: z.iso.datetime({ offset: true }).optional(),
    brief: z.boolean().optional()
  })
)
export const comparisonInput = lazyZodSchema(() =>
  z.strictObject({
    peers: z.array(entityRef).min(1).max(128).optional(),
    dimensions: z.array(portableDimension).min(1).max(128).optional(),
    discover: z.boolean().optional(),
    start: z.int().nonnegative().optional()
  })
)

const authorFields = lazyZodSchema(() =>
  z.strictObject({
    citations: citationInput.optional(),
    summary: z.string().max(2048).optional()
  })
)
const createInput = lazyZodSchema(() => pageDraft.safeExtend(authorFields.shape))
const patchInput = lazyZodSchema(() =>
  z
    .strictObject({
      ...identityFields.shape,
      ...authorFields.shape,
      addIdentity: identityFields.optional(),
      title: pageDraft.shape.title.optional(),
      kind: pageDraft.shape.kind.optional(),
      body: pageDraft.shape.body.optional(),
      sections: sectionInput.optional()
    })
    .refine((data) => !data.sections || data.body === undefined, {
      path: ['body'],
      error: 'Choose either a full body or section edits.'
    })
)

export function validateLensInput({ action, input, id }: LensRequest): void {
  switch (action) {
    case 'page.create':
      createInput.parse(input)
      break
    case 'page.patch':
      patchInput.parse(input)
      break
    case 'rules.set':
      rulesInput.required({ markdown: true }).parse(input)
      break
    case 'rules.toggle':
      rulesInput.omit({ markdown: true }).required({ enabled: true }).parse(input)
      break
    case 'check.upsert':
      checkDefinition.parse(input)
      break
    case 'evolution.add':
      evolutionInput.parse(input)
      break
    case 'forecast.history':
      forecastInput.parse(input ?? {})
      break
    case 'compare':
      if (id) {
        comparisonInput.parse(input ?? {})
      } else {
        comparisonInput.required({ peers: true, dimensions: true }).parse(input)
      }
      break
  }
}
