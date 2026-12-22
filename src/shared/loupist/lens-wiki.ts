import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { pageId, citationId } from './lens-id'
import { validFigi, validIsin, validLei } from './security-identifiers'

const label = lazyZodSchema(() =>
  z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((s) => s.isWellFormed() && !/\p{Cc}/u.test(s))
)
const currency = lazyZodSchema(() => z.string().regex(/^[A-Z][A-Z0-9]{2,15}$/))
export const entityRef = lazyZodSchema(() =>
  z.strictObject({
    key: label,
    name: label,
    aliases: z.array(label).max(64).optional(),
    identifiers: z
      .strictObject({
        figi: z
          .strictObject({
            value: z.string().refine(validFigi),
            level: z.enum([
              'share_class',
              'composite',
              'trading_venue',
              'crypto_asset',
              'crypto_pair',
              'crypto_product'
            ])
          })
          .optional(),
        isin: z
          .string()
          .max(12)
          .refine((value) => validIsin(value.toUpperCase()))
          .optional(),
        lei: z
          .string()
          .max(20)
          .refine((value) => validLei(value.toUpperCase()))
          .optional(),
        listing: z
          .strictObject({
            mic: z
              .string()
              .regex(/^[A-Z0-9]{4}$/i)
              .optional(),
            exchange: label.optional(),
            ticker: label,
            currency: currency.optional(),
            shareClass: label.optional()
          })
          .optional(),
        instrument: z
          .strictObject({
            category: z.enum([
              'equity',
              'bond',
              'fund',
              'etf',
              'crypto',
              'fx',
              'commodity',
              'index',
              'macro',
              'private',
              'other'
            ]),
            symbol: label,
            network: label.optional(),
            contract: label.optional()
          })
          .refine((i) => !i.contract || !!i.network)
          .optional()
      })
      .optional()
  })
)

export const portableDimension = lazyZodSchema(() =>
  z
    .strictObject({
      metric: label,
      unit: label,
      currency: currency.optional(),
      basis: label.optional(),
      measurementScope: label.optional(),
      shareClass: label.nullable().optional(),
      periodSelector: z.discriminatedUnion('mode', [
        z.strictObject({ mode: z.literal('exact'), period: label }),
        z.strictObject({ mode: z.literal('latest') })
      ])
    })
    .refine((d) => !['money', 'per_share'].includes(d.unit) || !!d.currency)
)

export const decimalLiteral = lazyZodSchema(() =>
  z
    .string()
    .max(130)
    .regex(/^[+-]?\d+(?:\.\d+)?$/)
    .refine((s) => s.replace(/\D/g, '').length <= 128)
)
export const decimalPredicate = lazyZodSchema(() =>
  z.union([
    z.strictObject({
      op: z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'neq', '>', '>=', '<', '<=', '=', '!=']),
      decimal: decimalLiteral
    }),
    z.strictObject({
      op: z.literal('between'),
      min: decimalLiteral,
      max: decimalLiteral,
      inclusive: z.boolean().optional()
    }),
    z.strictObject({ op: z.literal('contested') }),
    z.strictObject({ op: z.literal('stale'), maxAgeDays: z.int().nonnegative().max(365000) })
  ])
)
export const checkDefinition = lazyZodSchema(() => {
  const operand = z.strictObject({ entity: entityRef, dimension: portableDimension })
  return z.strictObject({
    id: citationId,
    label,
    target: z.discriminatedUnion('kind', [
      operand.extend({ kind: z.literal('metric') }),
      z.strictObject({
        kind: z.literal('derived'),
        op: z.enum(['ratio', 'diff', 'pct_change']),
        left: operand,
        right: operand
      })
    ]),
    triggerWhen: decimalPredicate,
    alertOnContested: z.boolean().default(true),
    enabled: z.boolean().default(true)
  })
})
export const snapshot = lazyZodSchema(() =>
  z.strictObject({
    observedAt: z.iso.datetime({ offset: true }),
    period: label,
    values: z.array(decimalLiteral).min(1).max(256),
    state: z.enum(['ok', 'triggered', 'contested', 'unbound', 'stale']),
    rightValues: z.array(decimalLiteral).min(1).max(256).optional(),
    rightPeriod: label.optional()
  })
)
export const lensCheck = lazyZodSchema(() =>
  checkDefinition.extend({
    pageId,
    createdAt: z.iso.datetime(),
    createdBy: z.enum(['agent', 'user', 'import']),
    lastSnapshot: snapshot.optional()
  })
)
export type EntityRef = z.infer<typeof entityRef>
export type PortableDimension = z.infer<typeof portableDimension>
export type LensCheck = z.infer<typeof lensCheck>
export type DecimalPredicate = z.infer<typeof decimalPredicate>
export type BoundEntity =
  | {
      status: 'bound'
      localWorldId: string
      displayLabel: string
      matchedBy: 'figi' | 'isin' | 'lei' | 'listing' | 'instrument' | 'alias'
      chartSymbol?: string
    }
  | { status: 'ambiguous'; candidates: { localWorldId: string; displayLabel: string }[] }
  | { status: 'unbound' }
export type BoundObservation = {
  observedAt: string
  period: string
  value: string
  dimension: PortableDimension
  contested: boolean
  sourceTitle: string
  url?: string
  excerpt: string
  restricted: boolean
  imported?: boolean
}
export const worldBindingStatus = lazyZodSchema(() =>
  z.union([
    z.object({ status: z.literal('ok') }),
    z.object({ status: z.enum(['degraded', 'error']), reason: z.string() })
  ])
)
export type WorldBindingStatus = z.infer<typeof worldBindingStatus>
export type WorldBindingPort = {
  resolveEntity(ref: EntityRef): BoundEntity
  getObservations(localWorldId: string, dimension?: PortableDimension): BoundObservation[]
}

export function comparisonPeers(
  page: { entities: EntityRef[]; peers: EntityRef[] },
  checks: LensCheck[]
) {
  const refs = [...page.entities, ...page.peers]
  for (const { target } of checks) {
    if (target.kind === 'metric') {
      refs.push(target.entity)
    } else {
      refs.push(target.left.entity, target.right.entity)
    }
  }
  return new Map(refs.map((ref) => [JSON.stringify(ref), ref]))
}
