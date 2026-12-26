import { decimalFormats } from '../../../../shared/loupist/decimal'
import type { WatchQuote } from '../../../../shared/desktop-assets'

type WatchQuoteDirection = 'up' | 'down' | 'flat'

type FormattedWatchQuote = {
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
  const formats = decimalFormats(locale)
  const formattedPrice = formats.price.format(quote.price)
  const currency = quote.currency?.trim()
  const priceText = currency ? `${formattedPrice} ${currency}` : formattedPrice

  if (typeof quote.changePercent !== 'number' || !Number.isFinite(quote.changePercent)) {
    return { priceText, deltaText: null, direction: null }
  }
  const change = quote.changePercent
  const deltaText = formats.percent.format(change / 100)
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
