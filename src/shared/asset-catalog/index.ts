import type { WatchEntry } from '../desktop-assets'

export type CatalogAsset = Readonly<{
  figi: string
  name: string
  ticker: string
  exchCode: string | null
  marketSector: string
  securityType: string
  compositeFIGI: string | null
  shareClassFIGI: string | null
  retrievedAt: string
}>

export function searchAssetCatalog(
  query: string,
  limit = 20,
  candidates: readonly CatalogAsset[] = []
): readonly CatalogAsset[] {
  const normalize = (text: string) =>
    text.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleUpperCase()
  const term = normalize(query)
  if (!term || !Number.isFinite(limit) || limit < 1) {
    return []
  }
  const exact = candidates.filter(({ figi, compositeFIGI, shareClassFIGI, ticker, exchCode }) =>
    [figi, compositeFIGI, shareClassFIGI, ticker, exchCode && `${ticker} ${exchCode}`].some(
      (value) => value && normalize(value) === term
    )
  )
  const matches = exact.length
    ? exact
    : candidates.filter(
        (asset) => normalize(asset.name).includes(term) || normalize(asset.ticker).startsWith(term)
      )
  return matches.slice(0, Math.min(limit, 50))
}

/** Use exact, unique workspace spellings only. A saved name never authorizes a listing. */
export function worldAssetAliases(entries: readonly WatchEntry[]): string[][] {
  const normalize = (name: string) => name.normalize('NFKC').trim().toUpperCase()
  const counts = new Map<string, number>()
  const rows = entries.map(({ asset, status, refreshDue }) => {
    const candidate = status === 'current' && !refreshDue ? asset.candidate : undefined
    const aliases = new Map<string, string>()
    for (const value of [
      asset.name,
      asset.ticker,
      candidate?.name,
      candidate?.ticker,
      candidate?.figi,
      candidate?.compositeFIGI,
      candidate?.shareClassFIGI
    ]) {
      if (value?.trim()) {
        aliases.set(normalize(value), value.trim())
      }
    }
    for (const key of aliases.keys()) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return aliases
  })
  return rows
    .map((row) => [...row].filter(([key]) => counts.get(key) === 1).map(([, name]) => name))
    .filter((names) => names.length > 1)
}
