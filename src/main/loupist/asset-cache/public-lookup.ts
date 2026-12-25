import { createHash } from 'node:crypto'
import type { CatalogAsset } from '../../../shared/asset-catalog'
import type { AssetCache, AssetGrant, AssetLookup, NormalizedQuery } from './index'
import issuers from '../../../../crates/loupist-knowledge/data/global_issuers.v1.json'
import venues from '../../../../crates/loupist-knowledge/data/venues.json'
import { parseRetryAfterHeaderMs } from '../../../shared/network/retry-after-header'
import { readFetchResponseTextWithinLimit } from '../../../shared/network/fetch-response-body'
import { validIsin } from '../../../shared/loupist/security-identifiers'
import { marketMic } from './entity-ref'
import { normalizeAssetQuery, validFigi, type AssetQuery, type OpenFigiTransport } from './openfigi'

// Only exchange-specific equity codes from https://www.openfigi.com/about/exchange-codes
const locations: Record<string, string> = {
  KP: 'XKRX',
  KQ: 'XKOS',
  UW: 'XNAS',
  UQ: 'XNAS',
  UR: 'XNAS',
  UN: 'XNYS',
  JT: 'XTKS',
  HK: 'XHKG',
  GF: 'XFRA',
  GY: 'XETR',
  FP: 'XPAR',
  CG: 'XSHG',
  CS: 'XSHE',
  LN: 'XLON',
  TT: 'XTAI',
  'TT (Taiwan Stock Exchange)': 'XTAI',
  CT: 'XTSE',
  AT: 'XASX',
  SE: 'XSWX',
  IB: 'XBOM',
  IS: 'XNSE',
  IM: 'XMIL',
  NA: 'XAMS',
  SP: 'XSES',
  SJ: 'XJSE',
  SS: 'XSTO',
  TB: 'XBKK',
  BB: 'XBRU',
  MF: 'XMEX'
}
export const nasdaqSegmentMics = ['XNGS', 'XNMS', 'XNCM'] as const
const nasdaqSegments: Record<string, string> = { UW: 'XNGS', UQ: 'XNMS', UR: 'XNCM' }
const segmentToOperating: Record<string, string> = { XNGS: 'XNAS', XNMS: 'XNAS', XNCM: 'XNAS' }

export function operatingMic(mic?: string) {
  return mic ? (segmentToOperating[mic] ?? mic) : undefined
}

export type NormalizedMappingQuery = NormalizedQuery & {
  kind: Exclude<NormalizedQuery['kind'], 'english-name'>
}

export function expandPublicQueries(query: NormalizedMappingQuery): NormalizedMappingQuery[]
export function expandPublicQueries(query: NormalizedQuery): NormalizedQuery[]
export function expandPublicQueries(query: NormalizedQuery): NormalizedQuery[] {
  if (query.micCode !== 'XNAS' || query.kind === 'english-name') {
    return [query]
  }
  return nasdaqSegmentMics.map((micCode) => ({ ...query, micCode }))
}

const mics = new Set<string>([
  ...Object.values(venues.venues),
  ...Object.values(locations),
  ...nasdaqSegmentMics
])
export function verifiedMic(
  candidate: { micCode?: string; exchCode?: string | null },
  requested?: string
) {
  // A country composite alone is insufficient. These legacy replies require a scoped MIC request.
  if (
    !candidate.micCode &&
    ((requested === 'XKRX' && candidate.exchCode === 'KS') ||
      (requested === 'XSWX' && candidate.exchCode === 'SW'))
  ) {
    return requested
  }
  const code = candidate.exchCode
  if (code && Object.hasOwn(nasdaqSegments, code)) {
    const segment = nasdaqSegments[code]
    if (candidate.micCode && candidate.micCode !== segment && candidate.micCode !== 'XNAS') {
      return
    }
    if (requested && Object.hasOwn(segmentToOperating, requested)) {
      return segment === requested ? requested : 'XNAS'
    }
    return 'XNAS'
  }
  const mic =
    code && (Object.hasOwn(locations, code) ? locations[code] : mics.has(code) ? code : undefined)
  if (candidate.micCode && mic && candidate.micCode !== mic) {
    return
  }
  return candidate.micCode || mic || undefined
}
const names = new Map(
  issuers.flatMap((issuer) =>
    issuer.aliases
      .filter((a) => a.lang === 'en')
      .map((a) => [a.name.toUpperCase(), a.name] as const)
  )
)

export function listingQuery(input: {
  query: string
  kind?: AssetQuery['kind']
  market?: string
  currency?: string
}) {
  const value = input.query.trim().toUpperCase()
  const kind = input.kind ?? (validFigi(value) ? 'figi' : validIsin(value) ? 'isin' : 'ticker')
  const micCode = input.market ? marketMic(input.market.trim()) : undefined
  const currency = input.currency?.trim().toUpperCase() || undefined
  if (
    (input.market && (!micCode || !mics.has(micCode))) ||
    (currency && !Intl.supportedValuesOf('currency').includes(currency))
  ) {
    return
  }
  if (
    kind === 'ticker' &&
    !/^(?:[0-9]{1,6}|[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,3})?)$/.test(value)
  ) {
    return
  }
  const normalizedValue =
    kind === 'ticker' && micCode === 'XHKG' && /^0+[1-9]\d*$/.test(value)
      ? value.replace(/^0+/, '')
      : value
  const identifier = kind === 'english-name' ? names.get(value) : normalizedValue
  if (!identifier) {
    return
  }
  try {
    return normalizeAssetQuery({
      kind,
      value: identifier,
      micCode,
      currency,
      marketSector: kind === 'ticker' && micCode ? 'Equity' : undefined
    })
  } catch {
    return undefined
  }
}

export const openFigiPost: OpenFigiTransport = async ({ url, body }, signal) => {
  const { getMainHttpClient } = await import('../../network/http-client')
  const response = await getMainHttpClient().fetch(url, {
    method: 'POST',
    body,
    credentials: 'omit',
    redirect: 'error',
    signal,
    headers: { 'Content-Type': 'application/json' }
  })
  return {
    status: response.status,
    retryAfterMs:
      parseRetryAfterHeaderMs(response.headers.get('retry-after'), 86_400_000) ?? undefined,
    body: await readFetchResponseTextWithinLimit(response, 2_000_000)
  }
}

function fingerprint(candidate: CatalogAsset, source: string, revision: number | null) {
  return createHash('sha256')
    .update(JSON.stringify([source, revision, candidate]))
    .digest('hex')
}

export function listingEvidence(result: AssetLookup, query: NormalizedQuery) {
  const evidence = result.status === 'candidates' ? result.evidence : result.lastKnown
  const status = result.status === 'pending' ? result.reason : result.status
  const listings =
    evidence?.candidates.flatMap((item) => {
      const {
        figi,
        name,
        ticker,
        exchCode,
        marketSector,
        securityType,
        compositeFIGI,
        shareClassFIGI,
        retrievedAt
      } = item
      if (!name || !ticker || !securityType || (query.kind === 'figi' && figi !== query.value)) {
        return []
      }
      if (query.micCode && verifiedMic(item, query.micCode) !== query.micCode) {
        return []
      }
      const candidate: CatalogAsset = {
        figi,
        name,
        ticker,
        exchCode,
        marketSector,
        securityType,
        compositeFIGI,
        shareClassFIGI,
        retrievedAt: retrievedAt ?? new Date(evidence.asOf).toISOString()
      }
      const digest = fingerprint(
        candidate,
        evidence.source === 'openfigi' ? 'cache' : evidence.source,
        evidence.revision
      )
      return [
        {
          candidate,
          stale: evidence.stale || result.status !== 'candidates' || evidence.partial,
          refreshDue: evidence.refreshDue,
          reference: { figi, digest, query }
        }
      ]
    }) ?? []
  return {
    listings,
    status: status === 'candidates' && !listings.length ? 'unverified' : status
  }
}

export function mergeListingEvidence(
  results: readonly AssetLookup[],
  queries: readonly NormalizedQuery[]
) {
  const seen = new Set<string>()
  const listings: ReturnType<typeof listingEvidence>['listings'] = []
  const statuses: ReturnType<typeof listingEvidence>['status'][] = []
  for (let i = 0; i < queries.length; i++) {
    const part = listingEvidence(results[i], queries[i])
    statuses.push(part.status)
    for (const item of part.listings) {
      if (!seen.has(item.candidate.figi)) {
        seen.add(item.candidate.figi)
        listings.push(item)
      }
    }
  }
  if (listings.length) {
    return { listings, status: 'candidates' as const }
  }
  const priority = ['rate-limit', 'transport', 'offline', 'uncached', 'unverified'] as const
  const status = priority.find((s) => statuses.includes(s)) ?? statuses[0]
  return { listings, status }
}

export async function lookupListingEvidence(
  cache: AssetCache,
  grant: AssetGrant,
  query: NormalizedQuery,
  online: boolean,
  current: () => boolean
) {
  const mode = online ? 'public' : 'local'
  const { kind } = query
  if (query.micCode === 'XNAS' && kind !== 'english-name') {
    const expanded = expandPublicQueries({ ...query, kind })
    const results = await cache.map(grant, expanded, mode)
    if (!current()) {
      throw new Error('Denied')
    }
    return mergeListingEvidence(results, expanded)
  }
  const result = await cache.lookup(grant, query, mode)
  if (!current()) {
    throw new Error('Denied')
  }
  return listingEvidence(result, query)
}
