import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import { setImmediate } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
declare const LOUPIST_ISSUER_PACK: string
import manifest from '../../../../crates/loupist-knowledge/data/issuer-sources.json'
import type { EntityRef } from '../../../shared/loupist/lens-wiki'
import { searchAssetCatalog } from '../../../shared/asset-catalog'
import legacy from '../../../../crates/loupist-knowledge/data/global_issuers.v1.json'
import groups from '../../../../crates/loupist-knowledge/data/group-names.json'
import { listingIdentity } from './entity-ref'

export const issuerVersion = manifest.digest
type Issuer = [id: string, lei: string, names: string[], listings: [string, string][]]
const key = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
const blocked = new Set([...groups, 'sol'])
export const ambiguousName = (name: string) => blocked.has(key(name))
let index = new Map<string, Issuer | null>()
let loading: Promise<void> | undefined
export function prepareIssuers() {
  loading ??= install().catch(() => {
    console.warn('[Loupist] Issuer catalog unavailable')
  })
  return loading
}
async function install() {
  const bytes =
    typeof LOUPIST_ISSUER_PACK === 'string'
      ? Buffer.from(LOUPIST_ISSUER_PACK, 'base64')
      : await readFile('crates/loupist-knowledge/data/global_issuers.v2.json.gz')
  if (createHash('sha256').update(bytes).digest('hex') !== issuerVersion) {
    throw new Error('Invalid issuer pack')
  }
  const rows: Issuer[] = JSON.parse((await promisify(gunzip)(bytes)).toString())
  const entries = new Map<string, Issuer | null>()
  for (const [i, row] of rows.entries()) {
    if (i % 256 === 0) {
      await setImmediate()
    }
    const [issuerId, lei, names, listings] = row
    for (const value of [
      issuerId,
      lei,
      ...names,
      ...listings.flatMap(([venue, ticker]) => [ticker, `${venue}:${ticker}`])
    ]) {
      const term = key(value)
      if (!term || ambiguousName(term)) {
        continue
      }
      entries.set(term, entries.has(term) && entries.get(term) !== row ? null : row)
    }
  }
  index = entries
}
const anchors = new Map(
  legacy.flatMap((row) =>
    row.listings.flatMap((l) => [l.symbol, l.ticker].map((name) => [key(name), l.symbol] as const))
  )
)
export const listingAnchor = (value: string) => anchors.get(key(value))
export function issuerFor(value: string) {
  const term = key(value)
  const row = index.get(term)
  if (!row) {
    return
  }
  if (
    term !== key(row[0]) &&
    !row[2].some((n) => key(n) === term) &&
    !term.includes(':') &&
    term !== key(row[1]) &&
    (row[3].length !== 1 || term.length < 4)
  ) {
    return
  }
  return row
}
export function issuerNames(value: string) {
  const row = issuerFor(value)
  if (!row) {
    if (index.size || ambiguousName(value)) {
      return []
    }
    const original = legacy.find((issuer) =>
      issuer.aliases.some((alias) => key(alias.name) === key(value))
    )
    return original?.aliases.map((a) => a.name).filter((n) => !ambiguousName(n)) ?? []
  }
  return [...row[2], row[1], ...row[3].map(([, t]) => t)].filter((n) => n && issuerFor(n) === row)
}
export function issuerForRef(ref: EntityRef) {
  const ids = ref.identifiers
  if (ids?.instrument && ids.instrument.category !== 'equity') {
    return
  }
  const listing = ids?.listing && listingIdentity(ids.listing)
  const byName = issuerFor(ref.name)
  const byLei = ids?.lei && issuerFor(ids.lei)
  const byListing = listing && issuerFor(`${listing.market}:${listing.ticker}`)
  const known = new Set([byName, byLei, byListing].filter(Boolean))
  if (known.size !== 1) {
    return
  }
  const row = byListing || byLei || byName
  if (!row || (ids?.lei && row[1] !== ids.lei.toUpperCase()) || (ids?.listing && !byListing)) {
    return
  }
  return row
}

export async function searchIssuerCatalog(query: string, limit = 20) {
  await prepareIssuers()
  const row = index.get(key(query))
  if (!row) {
    return []
  }
  const [issuerId, lei, names, listings] = row
  const name = names.find((n) => key(n) === key(query)) ?? names[0]
  return searchAssetCatalog(
    query,
    limit,
    listings.map(([mic, ticker]) => ({ issuerId, lei: lei || undefined, name, ticker, mic }))
  )
}
