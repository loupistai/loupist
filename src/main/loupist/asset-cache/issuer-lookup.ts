import type { EntityRef } from '../../../shared/loupist/lens-wiki'
import type { StorageClient } from '../storage/client'
import legacy from '../../../../crates/loupist-knowledge/data/global_issuers.v1.json'
import groups from '../../../../crates/loupist-knowledge/data/group-names.json'
import { searchAssetCatalog } from '../../../shared/asset-catalog'
import { listingIdentity } from './entity-ref'
import { issuerKey as key, strongTerm, type Issuer } from './issuer-keys'

export type IssuerEntry = { row: Issuer; names: string[] }
export type IssuerLookup = (term: string) => IssuerEntry | undefined
const blocked = new Set([...groups, 'sol'])
export const ambiguousName = (name: string) => blocked.has(key(name))
const anchors = new Map(
  legacy.flatMap((row) =>
    row.listings.flatMap((l) => [l.symbol, l.ticker].map((name) => [key(name), l.symbol] as const))
  )
)
export const listingAnchor = (value: string) => anchors.get(key(value))

// Lens owns a worker-local reader. Main callers get only the rows for the current operation.
let local: IssuerLookup | undefined
export function bindIssuerReader(reader?: IssuerLookup) {
  local = reader
}
export async function issuerBatch(
  storage: StorageClient,
  signal: AbortSignal,
  values: Iterable<string>
) {
  const distinct = new Set<string>()
  for (const value of values) {
    if (value) {
      distinct.add(key(value))
    }
  }
  const terms = [...distinct]
  const matches = new Map<string, IssuerEntry>()
  for (let i = 0; i < terms.length; i += 2048) {
    const { issuers } = await storage.assets(
      { op: 'issuers', terms: terms.slice(i, i + 2048) },
      signal
    )
    if (!issuers) {
      return
    }
    for (const [term, entry] of issuers) {
      const id = key(entry.row[0])
      const issuer = matches.get(id) ?? entry
      matches.set(id, issuer)
      matches.set(term, issuer)
    }
  }
  return (term: string) => matches.get(term)
}
function known(value: string, lookup = local) {
  const term = key(value)
  const entry = lookup?.(term)
  return entry && strongTerm(entry.row, term) ? entry : undefined
}
export function issuerFor(value: string, lookup?: IssuerLookup) {
  return known(value, lookup)?.row
}
export function issuerNames(value: string, lookup = local) {
  if (lookup) {
    return known(value, lookup)?.names ?? []
  }
  if (ambiguousName(value)) {
    return []
  }
  const original = legacy.find((issuer) =>
    issuer.aliases.some((alias) => key(alias.name) === key(value))
  )
  return original?.aliases.map((a) => a.name).filter((n) => !ambiguousName(n)) ?? []
}
export function issuerRefTerms(ref: Omit<EntityRef, 'key'>) {
  const ids = ref.identifiers
  const listing = ids?.listing && listingIdentity(ids.listing)
  return [ref.name, ids?.lei ?? '', listing ? `${listing.market}:${listing.ticker}` : '']
}
export function issuerForRef(ref: EntityRef, lookup?: IssuerLookup) {
  const ids = ref.identifiers
  if (ids?.instrument && ids.instrument.category !== 'equity') {
    return
  }
  const [byName, byLei, byListing] = issuerRefTerms(ref).map((value) =>
    value ? issuerFor(value, lookup) : undefined
  )
  const row = byListing || byLei || byName
  if (
    !row ||
    (ids?.lei && row[1] !== ids.lei.toUpperCase()) ||
    (ids?.listing && !byListing) ||
    [byName, byLei, byListing].some((other) => other && other[0] !== row[0])
  ) {
    return
  }
  return row
}
export function catalogMatches(query: string, limit = 20, lookup = local) {
  const row = lookup?.(key(query))?.row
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
