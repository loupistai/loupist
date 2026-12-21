import { watchChartId } from '../../../../shared/watch-listing'
import { searchAssetCatalog, type CatalogAsset } from '../../../../shared/asset-catalog'

const RAW_FIGI_RE = /^(?:BBG|KKG)[0-9A-Z]{9}$/i

const PRESERVED_ACRONYMS = new Set([
  'SK',
  'LG',
  'KT',
  'KB',
  'HD',
  'HMM',
  'NAVER',
  'NVIDIA',
  'TSMC',
  'AMD',
  'IBM',
  'ASML',
  'LVMH',
  'DBS',
  'BHP',
  'ETF',
  'ETP',
  'ADR',
  'AI',
  'US',
  'USA',
  'TR',
  'SDI',
  'SDS',
  'KODEX',
  'TIGER',
  'ORIX',
  'HSBC',
  'SAP',
  'KTB'
])

const TRAILING_LEGAL_SUFFIX_RE =
  /(?:\s+(?:CO\.?\s*LTD\.?|CORP(?:ORATION)?|INC\.?|PLC|LTD\.?|N\.?V\.?|S\.?E\.?|S\.?A\.?))+$/i

export type WatchDisplay = {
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

export function formatExchangeCode(exchCode: string | null | undefined): string {
  return exchCode?.trim().toUpperCase() ?? ''
}

/** Formats an uppercase catalog security name into clean title case while preserving market acronyms. */
export function formatCatalogCompanyName(rawName: string): string {
  const collapsed = rawName.trim().replace(/\s+/g, ' ')
  if (!collapsed) {
    return ''
  }
  if (/-SP ADR$/i.test(collapsed)) {
    const base = formatCatalogCompanyName(collapsed.replace(/-SP ADR$/i, ''))
    return `${base} (ADR)`
  }
  if (/-PREF$/i.test(collapsed)) {
    const base = formatCatalogCompanyName(collapsed.replace(/-PREF$/i, ''))
    return `${base} (Pref)`
  }
  const withoutSuffix = collapsed.replace(TRAILING_LEGAL_SUFFIX_RE, '').trim() || collapsed
  return withoutSuffix
    .split(' ')
    .map((word) => formatTitleWord(word))
    .join(' ')
}

function formatTitleWord(word: string): string {
  const upper = word.toUpperCase()
  if (PRESERVED_ACRONYMS.has(upper) || /^[A-Z0-9]+&[A-Z0-9]+$/.test(upper)) {
    return upper
  }
  if (/^[0-9]+[A-Z]+$/.test(upper)) {
    return upper
  }
  return upper.charAt(0) + upper.slice(1).toLowerCase()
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
  _locale: string,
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
  const formattedName = formatCatalogCompanyName(candidate.name)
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
  _locale: string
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
    companyName: formatCatalogCompanyName(exact.name) || exact.ticker,
    exchange: formatExchangeCode(exact.exchCode)
  }
}
