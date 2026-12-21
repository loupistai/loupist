import venues from '../../../../crates/loupist-knowledge/data/venues.json'
import type { CatalogAsset } from '../../../shared/asset-catalog'
import type { WatchEntry } from '../../../shared/desktop-assets'
import { entityRef, type EntityRef } from '../../../shared/loupist/lens-wiki'

type Listing = NonNullable<NonNullable<EntityRef['identifiers']>['listing']>
const exchanges = new Map(Object.entries(venues.venues))
const suffixes = new Map(Object.entries(venues.suffixes))
const upper = (value: string) => value.replace(/[a-z]/g, (letter) => letter.toUpperCase())

export function marketMic(value: string) {
  const code = upper(value)
  return exchanges.get(code) ?? (/^[A-Z0-9]{4}$/.test(code) ? code : undefined)
}

export function listingIdentity({ ticker, mic, exchange }: Listing) {
  let symbol = upper(ticker)
  const markets = new Set<string>()
  if (mic) {
    markets.add(mic.toUpperCase())
  }
  if (exchange) {
    markets.add(marketMic(exchange) ?? exchange)
  }
  const colon = symbol.indexOf(':')
  if (colon !== -1) {
    const prefix = marketMic(symbol.slice(0, colon))
    if (!prefix) {
      return
    }
    markets.add(prefix)
    symbol = symbol.slice(colon + 1)
  }
  const dot = symbol.lastIndexOf('.')
  const suffix = dot !== -1 && suffixes.get(symbol.slice(dot + 1))
  if (suffix) {
    markets.add(suffix)
    symbol = symbol.slice(0, dot)
  }
  if (!symbol || symbol.trim() !== symbol || symbol.includes(':') || markets.size !== 1) {
    return
  }
  return { ticker: symbol, market: [...markets][0] }
}

export function candidateRef(candidate: CatalogAsset) {
  const { figi, name, compositeFIGI, shareClassFIGI } = candidate
  const level =
    figi === shareClassFIGI ? 'share_class' : figi === compositeFIGI ? 'composite' : 'trading_venue'
  return entityRef.safeParse({
    key: figi,
    name,
    identifiers: { figi: { value: figi, level } }
  }).data
}

export function watchEntityRef({ asset, status, refreshDue }: WatchEntry) {
  if (
    status === 'current' &&
    asset.candidate &&
    !refreshDue &&
    (asset.ticker || (!asset.market.trim() && !asset.currency.trim()))
  ) {
    return candidateRef(asset.candidate)
  }
  const name = asset.name.trim()
  const symbol = asset.ticker ?? name
  if (status !== 'manual' || !/^[A-Za-z0-9][A-Za-z0-9.:/_-]*$/.test(symbol)) {
    return
  }
  const listing = listingIdentity({ ticker: symbol, exchange: asset.market.trim() })
  if (!listing || !marketMic(listing.market)) {
    return
  }
  const { ticker, market: mic } = listing
  const currency = asset.currency.trim() || undefined
  return entityRef.safeParse({
    key: [mic, ticker, currency].filter(Boolean).join(':'),
    name,
    identifiers: { listing: { ticker, mic, currency } }
  }).data
}
