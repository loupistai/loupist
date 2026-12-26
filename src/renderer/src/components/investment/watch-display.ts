import { knownMic, marketMic } from '../../../../shared/loupist/venues'
import { watchChartId } from '../../../../shared/watch-listing'
import { searchAssetCatalog, type CatalogAsset } from '../../../../shared/asset-catalog'

const RAW_FIGI_RE = /^(?:BBG|KKG)[0-9A-Z]{9}$/i

const CATALOG_BRANDS = new Set(['NAVER', 'NVIDIA', 'KODEX', 'TIGER'])
const LEGAL_FORM =
  /^(?:株式会社|有限会社|주식회사|\(주\)|㈜)\s*|\s*(?:株式会社|有限会社|주식회사|\(주\)|㈜|股份有限公司|有限公司)$/gu
const TRAILING_LEGAL_SUFFIX_RE =
  /(?:\s+(?:CO\.?\s*LTD\.?|CORP(?:ORATION)?|INC\.?|PLC|LTD\.?|N\.?V\.?|S\.?E\.?|S\.?A\.?|GMBH|AG|B\.?V\.?|S\.?P\.?A\.?))+$/i

type WatchDisplay = {
  primaryName: string
  ticker: string
  exchange: string
  currency: string
  figi: string
  note: string
  chartSymbol: string
}

/** True when a stored asset name is a bare OpenFIGI/Bloomberg identifier rather than a readable label. */
export function isRawFigi(value: string): boolean {
  return RAW_FIGI_RE.test(value.trim())
}

function formatExchangeCode(exchCode: string | null | undefined): string {
  return exchCode?.trim().toUpperCase() ?? ''
}

function formatCatalogCompanyName(candidate: CatalogAsset, locale: string): string {
  const collapsed = candidate.name.trim().replace(/\s+/g, ' ')
  const marker = /-(?:SP ADR|PREF)$/i.exec(collapsed)?.[0] ?? ''
  const base = collapsed.slice(0, collapsed.length - marker.length)
  const name = base.replace(LEGAL_FORM, '').replace(TRAILING_LEGAL_SUFFIX_RE, '').trim() || base
  const ticker = candidate.ticker.toUpperCase()
  const title = name
    .split(' ')
    .map((word) => {
      if (/\p{Ll}/u.test(word)) {
        return word
      }
      const upper = word.toUpperCase()
      const mic = marketMic(upper)
      if (
        upper === ticker ||
        CATALOG_BRANDS.has(upper) ||
        (mic && knownMic(mic)) ||
        /^(?:[A-Z]{1,4}|(?:\p{Lu}\.){2,}|[A-Z0-9]+&[A-Z0-9]+|[0-9]+[A-Z]+)$/u.test(upper)
      ) {
        return word
      }
      return word
        .toLocaleLowerCase(locale)
        .replace(/^\p{L}/u, (first) => first.toLocaleUpperCase(locale))
    })
    .join(' ')
  return title + marker
}

function resolveUserNote(typedName: string, primaryName: string, candidate: CatalogAsset): string {
  const trimmed = typedName.trim()
  if (!trimmed || isRawFigi(trimmed)) {
    return ''
  }
  const lower = trimmed.toLowerCase()
  const known = [
    primaryName,
    candidate.name,
    candidate.ticker,
    candidate.compositeFIGI,
    candidate.shareClassFIGI
  ]
  for (const label of known) {
    if (!label) {
      continue
    }
    const target = label.toLowerCase()
    if (lower === target || (trimmed.length <= 6 && target.startsWith(lower))) {
      return ''
    }
  }
  return trimmed
}

/** Resolves a watchlist asset into clean display fields without leaking raw FIGIs or empty-field placeholders. */
export function resolveWatchDisplay(
  asset: {
    name: string
    ticker?: string
    market: string
    currency: string
    candidate?: CatalogAsset
  },
  locale: string,
  entryId?: string
): WatchDisplay {
  const candidate = asset.candidate
  if (!candidate) {
    const cleanName = asset.name.trim()
    return {
      primaryName: cleanName,
      ticker: asset.ticker ?? '',
      exchange: asset.market.trim(),
      currency: asset.currency.trim(),
      figi: '',
      note: '',
      chartSymbol: entryId
        ? watchChartId({ id: entryId, asset })
        : (asset.ticker ?? cleanName).toUpperCase()
    }
  }
  const formattedName = formatCatalogCompanyName(candidate, locale)
  const primaryName =
    asset.ticker && asset.name !== asset.ticker ? asset.name : formattedName || candidate.ticker
  const ticker = candidate.ticker.trim()
  return {
    primaryName,
    ticker,
    exchange: asset.market.trim() || formatExchangeCode(candidate.exchCode),
    currency: asset.currency.trim(),
    figi: candidate.figi,
    note: resolveUserNote(asset.name, primaryName, candidate),
    chartSymbol: entryId ? watchChartId({ id: entryId, asset }) : candidate.figi
  }
}

export function watchListingLabel({ primaryName, ticker, exchange, currency }: WatchDisplay) {
  return [primaryName, ticker !== primaryName ? ticker : '', exchange, currency]
    .filter(Boolean)
    .join(' · ')
}

export function lookupChartCatalogMeta(
  symbol: string,
  locale: string
): { companyName: string; exchange: string } | null {
  const clean = symbol.trim()
  if (!clean) {
    return null
  }
  const matches = searchAssetCatalog(clean, 50)
  const identifier = clean.toUpperCase()
  const tickers = matches.filter((item) => item.ticker.toUpperCase() === identifier)
  const exact =
    matches.find((item) => item.figi.toUpperCase() === identifier) ??
    (tickers.length === 1 && matches.length < 50 ? tickers[0] : undefined)
  if (!exact) {
    return null
  }
  return {
    companyName: formatCatalogCompanyName(exact, locale) || exact.ticker,
    exchange: formatExchangeCode(exact.exchCode)
  }
}
