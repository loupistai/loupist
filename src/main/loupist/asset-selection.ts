import type { AssetSelection } from '../../shared/asset-selection'
import type { CatalogAsset } from '../../shared/asset-catalog'
import type { WatchEntry } from '../../shared/desktop-assets'
import { listingQuery } from './asset-cache/public-lookup'
import type { SavedAsset } from './asset-watchlist'

export type Choice = {
  query: string
  reference: NonNullable<SavedAsset['reference']>
  stale: boolean
  origin?: string
}

export function choiceMatches(chosen: Choice, entry: SavedAsset['entry']) {
  if (chosen.stale || chosen.query !== (entry.ticker ?? entry.name).trim()) {
    return false
  }
  const query = chosen.reference.query
  if (!query) {
    return !entry.market && !entry.currency
  }
  const requested = listingQuery({
    query: chosen.query,
    kind: query.kind,
    market: entry.market,
    currency: entry.currency
  })
  return JSON.stringify(requested) === JSON.stringify(query)
}

export function savedSelection(
  scope: string,
  reference: Choice['reference'],
  candidate: CatalogAsset,
  currency: string,
  stale: boolean
): AssetSelection {
  return {
    source: 'openfigi',
    id: reference.figi,
    revision: reference.digest,
    scope,
    name: candidate.name,
    ticker: candidate.ticker,
    market: candidate.exchCode,
    unit: null,
    currency: currency.trim() || null,
    stale
  }
}

export function choiceForReuse(
  entries: WatchEntry[],
  request: { id: string; revision: string }
): Choice | null {
  const row = entries.find((entry) => entry.id === request.id)
  const selection = row?.selection
  if (
    !row ||
    row.status !== 'current' ||
    selection?.source !== 'openfigi' ||
    selection.stale ||
    selection.revision !== request.revision
  ) {
    return null
  }
  return {
    origin: row.id,
    query: (row.asset.ticker ?? row.asset.name).trim(),
    reference: { figi: selection.id, digest: selection.revision },
    stale: false
  }
}

export async function presentWatchEntry(
  scope: string,
  { id, entry, reference }: SavedAsset,
  evidence: (
    figi: string,
    query?: Choice['reference']['query']
  ) => Promise<
    | {
        candidate: CatalogAsset
        stale: boolean
        refreshDue?: boolean
        reference: Choice['reference']
      }
    | undefined
  >
): Promise<WatchEntry> {
  if (!reference) {
    return { id, asset: entry, status: 'manual' }
  }
  const match = await evidence(reference.figi, reference.query).catch(() => undefined)
  if (!match) {
    return { id, asset: entry, status: 'missing' }
  }
  if (match.reference.digest !== reference.digest) {
    return { id, asset: entry, status: 'changed' }
  }
  return {
    id,
    asset: { ...entry, candidate: match.candidate },
    selection: savedSelection(scope, reference, match.candidate, entry.currency, match.stale),
    refreshDue: match.refreshDue,
    status: match.stale ? 'stale' : 'current'
  }
}
