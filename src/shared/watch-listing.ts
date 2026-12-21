import type { WatchEntry } from './desktop-assets'

export function isWatchTicker(value: string) {
  return /^[A-Za-z0-9][A-Za-z0-9./_-]{0,39}$/.test(value)
}

export function isValidWatchField(value: string): boolean {
  return value.length <= 256 && value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
}

export function isListingId(value: string) {
  return /^(?:watch:|[A-Z]{2}G[0-9A-Z]{9}$)/i.test(value)
}

export function watchChartId({ id, asset }: Pick<WatchEntry, 'id' | 'asset'>): string {
  if (asset.market.trim() || asset.currency.trim()) {
    return `watch:${id}`
  }
  if (asset.candidate) {
    return asset.candidate.figi
  }
  const name = (asset.ticker ?? asset.name).trim().toUpperCase()
  if (name.length <= 120 && name !== '__EMPTY__' && !isListingId(name)) {
    return name
  }
  return `watch:${id}`
}
