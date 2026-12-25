import { describe, expect, it } from 'vitest'
import { formatWatchQuote, watchDeltaToneClass } from './watch-quote-format'

describe('formatWatchQuote', () => {
  it('returns null when real quote data is absent or non-finite', () => {
    expect(formatWatchQuote(undefined, 'en-US')).toBeNull()
    expect(formatWatchQuote({ price: Number.NaN }, 'en-US')).toBeNull()
  })

  it('formats price, optional currency, and directional delta for live streams', () => {
    expect(
      formatWatchQuote({ price: 142.35, currency: 'USD', changePercent: 2.145 }, 'en-US')
    ).toEqual({
      priceText: '142.35 USD',
      deltaText: '+2.15%',
      direction: 'up'
    })
    expect(formatWatchQuote({ price: 68200, changePercent: -1.4 }, 'ko-KR')).toEqual({
      priceText: '68,200',
      deltaText: '-1.40%',
      direction: 'down'
    })
    expect(formatWatchQuote({ price: 100, changePercent: 0 }, 'en-US')).toEqual({
      priceText: '100',
      deltaText: '0.00%',
      direction: 'flat'
    })
    expect(formatWatchQuote({ price: 50 }, 'en-US')).toEqual({
      priceText: '50',
      deltaText: null,
      direction: null
    })
  })

  it('maps delta directions to semantic design tokens', () => {
    expect(watchDeltaToneClass('up')).toBe('text-status-success')
    expect(watchDeltaToneClass('down')).toBe('text-destructive')
    expect(watchDeltaToneClass('flat')).toBe('text-muted-foreground')
    expect(watchDeltaToneClass(null)).toBe('text-muted-foreground')
  })
})
