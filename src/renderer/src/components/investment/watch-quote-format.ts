import type { WatchQuote } from '../../../../shared/desktop-assets'

export type WatchQuoteDirection = 'up' | 'down' | 'flat'

export type FormattedWatchQuote = {
  priceText: string
  deltaText: string | null
  direction: WatchQuoteDirection | null
}

type QuoteInput = {
  price: number
  changePercent?: number
  currency?: string
}

export function formatWatchQuote(
  quote: QuoteInput | Pick<WatchQuote, 'price' | 'changePercent' | 'currency'> | undefined,
  locale: string
): FormattedWatchQuote | null {
  if (!quote || typeof quote.price !== 'number' || !Number.isFinite(quote.price)) {
    return null
  }
  const formattedPrice = quote.price.toLocaleString(locale, { maximumSignificantDigits: 12 })
  const currency = quote.currency?.trim()
  const priceText = currency ? `${formattedPrice} ${currency}` : formattedPrice

  if (typeof quote.changePercent !== 'number' || !Number.isFinite(quote.changePercent)) {
    return { priceText, deltaText: null, direction: null }
  }
  const change = quote.changePercent
  const deltaText = `${change.toLocaleString(locale, {
    signDisplay: 'exceptZero',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}%`
  const direction: WatchQuoteDirection = change > 0 ? 'up' : change < 0 ? 'down' : 'flat'
  return { priceText, deltaText, direction }
}

export function watchDeltaToneClass(direction: WatchQuoteDirection | null): string {
  if (direction === 'up') {
    return 'text-status-success'
  }
  if (direction === 'down') {
    return 'text-destructive'
  }
  return 'text-muted-foreground'
}
