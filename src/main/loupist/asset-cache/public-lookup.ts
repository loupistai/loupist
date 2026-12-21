import { createHash } from 'node:crypto'
import type { CatalogAsset } from '../../../shared/asset-catalog'
import type { AssetLookup, NormalizedQuery } from './index'
import issuers from '../../../../crates/loupist-knowledge/data/global_issuers.v1.json'
import venues from '../../../../crates/loupist-knowledge/data/venues.json'
import { parseRetryAfterHeaderMs } from '../../../shared/network/retry-after-header'
import { readFetchResponseTextWithinLimit } from '../../../shared/network/fetch-response-body'
import { validIsin } from '../../../shared/loupist/security-identifiers'
import { marketMic } from './entity-ref'
import { normalizeAssetQuery, validFigi, type AssetQuery, type OpenFigiTransport } from './openfigi'

const mics = new Set<string>(Object.values(venues.venues))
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
  const identifier = kind === 'english-name' ? names.get(value) : value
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
      if (query.micCode === 'XKRX' && (!exchCode || !['KS', 'KP', 'XKRX'].includes(exchCode))) {
        return []
      }
      if (query.micCode === 'XKOS' && (!exchCode || !['KQ', 'XKOS'].includes(exchCode))) {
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
