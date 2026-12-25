import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { pageId } from './lens-id'

export const kinds = [
  'contested_claim',
  'duplicate_entity',
  'duplicate_page',
  'forecast_due',
  'broken_binding',
  'broken_link',
  'stale_claim',
  'distillation_lag',
  'long_page',
  'orphan',
  'unlinked_mention',
  'relative_date',
  'missing_citation'
] as const
export type SignalKind = (typeof kinds)[number]
export const signalSchema = lazyZodSchema(() =>
  z
    .strictObject({
      kind: z.enum(kinds),
      pageId: pageId.optional(),
      revisionId: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional()
    })
    .refine((s) => !!s.pageId || !!s.revisionId)
)
export type HealthSignal = z.infer<typeof signalSchema>

export function worldSignals(
  rows: readonly {
    from: string
    fromId: string
    revisionId: string
    historical: boolean
    contested: boolean
    url?: string
    observation?: unknown
  }[]
) {
  const found: HealthSignal[] = []
  const labels = new Map<string, string>()
  const sources = new Map<string, Set<string>>()
  for (const h of rows) {
    const revisionId = h.revisionId
    const name = h.from.normalize('NFKC').toLowerCase().trim()
    if (h.contested) {
      found.push({ kind: 'contested_claim', revisionId })
    }
    if (labels.has(name) && labels.get(name) !== h.fromId) {
      found.push({ kind: 'duplicate_entity', revisionId })
    }
    labels.set(name, h.fromId)
    if (h.historical && !h.observation) {
      found.push({ kind: 'stale_claim', revisionId })
    }
    if (!h.historical && h.url) {
      const set = sources.get(h.fromId) ?? new Set()
      if (set.size === 2 && !set.has(h.url)) {
        found.push({ kind: 'distillation_lag', revisionId })
      }
      sources.set(h.fromId, set.add(h.url))
    }
  }
  return found
}
