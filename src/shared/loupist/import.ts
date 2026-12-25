import { z } from 'zod'
import { label } from './world-fields'
import { ChartBarSchema } from '../rpc-contract/chart-params'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export type ConnectorRank = 15 | 30 | 40
export type StructuredInput = {
  raw: string
  connector?: string
  rank?: ConnectorRank
  url?: string
  publisher?: string
  title?: string
}

export const importPreview = lazyZodSchema(() => {
  const hash = z.string().regex(/^[0-9a-f]{64}$/)
  const figure = z.object({
    start: z.int().nonnegative(),
    end: z.int().positive(),
    row: z.int().positive(),
    pointer: z.string(),
    period: z.string(),
    label: z.string(),
    power: z.int().nonnegative(),
    title: label,
    amount: label,
    rawValue: z.string(),
    rawUnit: z.string().optional(),
    subject: z.object({
      name: label,
      symbol: label.nullable(),
      claim: z
        .object({
          ticker: z.string(),
          venue: z.string(),
          instrument: z.string(),
          network: z.string(),
          isin: z.string(),
          figi: z.string(),
          figiLevel: z.string()
        })
        .optional(),
      aliases: z.array(z.strictObject({ lang: z.string(), script: z.string(), name: z.string() }))
    }),
    observation: z.object({
      measurement: z.object({
        metric: label,
        unit: z.string(),
        measurementScope: z.string(),
        basis: z.string(),
        denomination: z.union([z.literal('nonMonetary'), z.object({ currency: z.string() })])
      }),
      value: z.strictObject({ value: z.string(), scale: z.int().nonnegative() })
    })
  })
  return z.strictObject({
    review: hash,
    conflicts: z.array(z.string().nullable()),
    existingRevisions: z.array(hash.nullable()).optional(),
    batch: z.strictObject({
      digest: hash,
      authorityRank: z.union([z.literal(10), z.literal(15), z.literal(30), z.literal(40)]),
      originTaintJson: z.literal('["custom_connection"]'),
      figures: z.array(figure).max(100_000),
      identityReview: z.array(z.string()),
      issues: z
        .array(
          z.strictObject({
            row: z.int().positive(),
            field: z.string().min(1).max(64),
            reason: z.string().min(1).max(512)
          })
        )
        .optional(),
      blocks: z.array(z.string()),
      chart: z
        .strictObject({
          symbol: z.string(),
          bars: z.array(ChartBarSchema),
          tf: z.enum(['1m', '1D'])
        })
        .nullable()
    })
  })
})
export type ImportPreview = z.infer<typeof importPreview>

export const replayedImport = lazyZodSchema(() => {
  const hash = z.string().regex(/^[0-9a-f]{64}$/)
  return z.strictObject({
    replayed: z.literal(true),
    digest: hash,
    revisionIds: z.array(hash).min(1),
    existingRevisions: z.array(hash.nullable()).optional(),
    conflicts: z.array(z.string().nullable())
  })
})
export type ReplayedImport = z.infer<typeof replayedImport>
