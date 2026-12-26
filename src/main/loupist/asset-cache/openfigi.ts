import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { CatalogAsset } from '../../../shared/asset-catalog'
import { validFigi, validIsin } from '../../../shared/loupist/security-identifiers'

export { validFigi }

export const querySchema = lazyZodSchema(() =>
  z.strictObject({
    kind: z.enum(['ticker', 'isin', 'figi', 'english-name']),
    value: z.string().trim().min(1).max(120),
    exchCode: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9]{1,12}$/)
      .optional(),
    micCode: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{4}$/)
      .optional(),
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    marketSector: z
      .enum(['Equity', 'Curncy', 'Corp', 'Govt', 'Index', 'Comdty', 'Muni', 'Mtge', 'Pfd', 'M-Mkt'])
      .optional(),
    securityType: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9 /&.-]{0,63}$/)
      .optional(),
    includeUnlistedEquities: z.boolean().default(false)
  })
)

export type AssetQuery = Readonly<z.input<typeof querySchema>>
export type MappingQuery = AssetQuery & { kind: Exclude<AssetQuery['kind'], 'english-name'> }
export type NormalizedQuery = Readonly<z.output<typeof querySchema>>

export function normalizeAssetQuery(input: AssetQuery): NormalizedQuery {
  const parsed = querySchema.safeParse(input)
  if (parsed.success) {
    const q = parsed.data
    const valid = {
      figi: validFigi,
      isin: validIsin,
      ticker: (value: string) => /^[A-Za-z0-9][A-Za-z0-9./_-]{0,39}$/.test(value),
      'english-name': (value: string) =>
        /^[\p{L}\p{N}][\p{L}\p{N}\p{M} &.,'’()-]*$/u.test(value) && /\p{L}/u.test(value)
    }
    if (valid[q.kind](q.value) && !(q.exchCode && q.micCode)) {
      return Object.freeze(q)
    }
  }
  throw new Error('Invalid public instrument query')
}

export type OpenFigiRequest = Readonly<{
  url: 'https://api.openfigi.com/v3/mapping' | 'https://api.openfigi.com/v3/search'
  body: string
}>

export type OpenFigiTransport = (
  request: OpenFigiRequest,
  signal: AbortSignal
) => Promise<{
  status: number
  body: string
  retryAfterMs?: number
}>

export function requestFor(queries: readonly NormalizedQuery[]): OpenFigiRequest {
  const jobs = queries.map(
    ({
      kind,
      value,
      marketSector,
      exchCode,
      micCode,
      currency,
      securityType,
      includeUnlistedEquities
    }) => {
      const filters = {
        marketSecDes: marketSector,
        exchCode,
        micCode,
        currency,
        securityType,
        includeUnlistedEquities
      }
      if (kind === 'english-name') {
        return { query: value, ...filters }
      }
      const idType = { ticker: 'TICKER', isin: 'ID_ISIN', figi: 'ID_BB_GLOBAL' }[kind]
      return { idType, idValue: value, ...filters }
    }
  )
  return queries[0].kind === 'english-name'
    ? { url: 'https://api.openfigi.com/v3/search', body: JSON.stringify(jobs[0]) }
    : { url: 'https://api.openfigi.com/v3/mapping', body: JSON.stringify(jobs) }
}

const candidateSchema = lazyZodSchema(() => {
  const figi = z.string().refine(validFigi)
  const text = z
    .string()
    .min(1)
    .max(512)
    .refine((s) => s.trim().length > 0 && !/\p{Cc}/u.test(s))
  return z
    .object({
      figi,
      micCode: text.optional(),
      currency: text.optional(),
      name: text.nullable(),
      ticker: text.nullable(),
      exchCode: text.nullable(),
      marketSector: text,
      securityType: text.nullable(),
      compositeFIGI: figi.nullable(),
      shareClassFIGI: figi.nullable(),
      securityType2: text.nullable().optional(),
      securityDescription: text.nullable().optional()
    })
    .refine((c) => c.name !== null || c.ticker !== null)
})

export type AssetCandidate = Readonly<z.output<typeof candidateSchema> & { retrievedAt?: string }>

function matches(q: NormalizedQuery, c: AssetCandidate, catalog = false) {
  return (
    (!q.exchCode || q.exchCode === c.exchCode) &&
    (!q.micCode || !c.micCode || q.micCode === c.micCode) &&
    (!q.currency || !c.currency || q.currency === c.currency) &&
    (!q.marketSector || q.marketSector === c.marketSector) &&
    (!q.securityType || q.securityType === c.securityType) &&
    (q.kind !== 'ticker' || q.value === c.ticker) &&
    (q.kind !== 'figi' ||
      q.value === c.figi ||
      (catalog && (q.value === c.compositeFIGI || q.value === c.shareClassFIGI)))
  )
}

export function catalogMatches(q: NormalizedQuery, rows: readonly CatalogAsset[]) {
  return rows.flatMap((row) => {
    const parsed = candidateSchema.safeParse(row)
    const asOf = Date.parse(row.retrievedAt)
    if (!parsed.success || !matches(q, parsed.data, true) || !Number.isFinite(asOf)) {
      return []
    }
    return [{ candidate: { ...parsed.data, retrievedAt: row.retrievedAt }, asOf }]
  })
}

const envelope = lazyZodSchema(() =>
  z.strictObject({
    data: z.array(z.unknown()).max(1000).optional(),
    warning: z.string().optional(),
    next: z.string().min(1).max(2048).optional()
  })
)

export type Outcome =
  | { kind: 'miss' }
  | {
      kind: 'candidates'
      candidates: readonly AssetCandidate[]
      partial: boolean
      damaged: boolean
    }

export function validateJob(q: NormalizedQuery, job: unknown): Outcome | null {
  const result = envelope.safeParse(job)
  if (!result.success) {
    return null
  }
  const { data, warning, next } = result.data
  if (warning !== undefined) {
    return q.kind !== 'english-name' && warning === 'No identifier found.' && !data && !next
      ? { kind: 'miss' }
      : null
  }
  if (!data || (next && q.kind !== 'english-name')) {
    return null
  }
  if (!data.length) {
    return !next && q.kind === 'english-name' ? { kind: 'miss' } : null
  }
  const candidates = data.flatMap((row) => {
    const parsed = candidateSchema.safeParse(row)
    return parsed.success && matches(q, parsed.data) ? [parsed.data] : []
  })
  const damaged = candidates.length !== data.length
  return candidates.length
    ? { kind: 'candidates', candidates, partial: !!next || damaged, damaged }
    : null
}

export function responseJobs(body: string, queries: readonly NormalizedQuery[]): unknown[] {
  if (typeof body !== 'string' || Buffer.byteLength(body) > 2_000_000) {
    return []
  }
  try {
    const decoded: unknown = JSON.parse(body)
    if (queries[0].kind === 'english-name') {
      return [decoded]
    }
    return Array.isArray(decoded) && decoded.length === queries.length ? decoded : []
  } catch {
    return []
  }
}
