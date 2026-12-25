import { describe, expect, it } from 'vitest'
import { resolveChartHeadline } from './chart-headline'
import { sampleMinutes } from './chart-sample'

describe('resolveChartHeadline', () => {
  it('prefers producer quoteRef and recomputes live ticks with zero drift', () => {
    const day1 = Date.UTC(2026, 11, 23)
    const day2 = Date.UTC(2026, 11, 24)
    const headline = resolveChartHeadline({
      resolution: '1m',
      source: 'Live tape',
      events: [],
      bars: [
        { timestamp: Date.UTC(2026, 11, 24, 1, 0), close: 71400 },
        { timestamp: Date.UTC(2026, 11, 24, 1, 1), close: 72100 }
      ],
      series: {
        '1D': {
          source: 'Daily',
          events: [],
          bars: [
            { timestamp: day1, close: 69000 },
            { timestamp: day2, close: 69500 }
          ]
        }
      },
      quoteRef: {
        referenceClose: 70000,
        basis: 'prev_close',
        session: 'regular',
        referenceAtMs: Date.UTC(2026, 11, 24, 0, 5)
      },
      feed: {
        reconnecting: false,
        quote: { price: 72800, observedMs: Date.UTC(2026, 11, 24, 1, 2) }
      }
    })
    expect(headline).toEqual({
      price: 72800,
      observedMs: Date.UTC(2026, 11, 24, 1, 2),
      referenceClose: 70000,
      delta: 2800,
      changePercent: 4,
      basis: 'prev_close',
      session: 'regular',
      derived: false
    })
  })

  it('invalidates stale quoteRef when newer 1D history supersedes referenceAtMs', () => {
    const day1 = Date.UTC(2026, 11, 21)
    const day2 = Date.UTC(2026, 11, 22)
    const day3 = Date.UTC(2026, 11, 23)
    const headline = resolveChartHeadline({
      resolution: '1D',
      source: 'Daily',
      events: [],
      bars: [
        { timestamp: day1, close: 100 },
        { timestamp: day2, close: 110 },
        { timestamp: day3, close: 121 }
      ],
      quoteRef: {
        referenceClose: 100,
        basis: 'prev_close',
        referenceAtMs: day1
      }
    })
    expect(headline).toEqual({
      price: 121,
      observedMs: day3,
      referenceClose: 110,
      delta: 11,
      changePercent: 10,
      basis: 'prior_day',
      derived: false
    })
  })

  it('computes Tier 2 headline across stitched 1D history and KST pre-market 1m bars', () => {
    const kstYesterday = Date.UTC(2026, 11, 23)
    // 2026-12-23T23:05:00Z = 2026-12-24 08:05 KST
    const kstPreMarket = Date.UTC(2026, 11, 23, 23, 5)
    const headline = resolveChartHeadline({
      resolution: '1m',
      source: 'Live 1m',
      sessionTimezone: 'Asia/Seoul',
      events: [],
      bars: [{ timestamp: kstPreMarket, close: 72800 }],
      series: {
        '1D': {
          source: 'KRX Daily',
          events: [],
          bars: [
            { timestamp: Date.UTC(2026, 11, 22), close: 69000 },
            { timestamp: kstYesterday, close: 70000 }
          ]
        }
      }
    })
    expect(headline).toEqual({
      price: 72800,
      observedMs: kstPreMarket,
      referenceClose: 70000,
      delta: 2800,
      changePercent: 4,
      basis: 'prior_day',
      derived: false
    })
  })

  it('derives +4.97% on LUMA-replay multi-day intraday bars (Tier 3)', () => {
    const bars = sampleMinutes().slice(0, 390 * 8)
    const headline = resolveChartHeadline({
      resolution: '1m',
      source: 'LUMA · Minute replay',
      events: [],
      bars
    })
    expect(headline?.basis).toBe('utc_day')
    expect(headline?.derived).toBe(true)
    expect(headline?.referenceClose).toBe(112.7)
    expect(headline?.price).toBe(118.3)
    expect(headline?.changePercent).toBeCloseTo(4.968944099, 6)
  })

  it('labels coarse-only 1W history as period (Tier 4)', () => {
    const week1 = Date.UTC(2026, 11, 7)
    const week2 = Date.UTC(2026, 11, 14)
    const headline = resolveChartHeadline({
      resolution: '1W',
      source: 'Weekly',
      events: [],
      bars: [
        { timestamp: week1, close: 200 },
        { timestamp: week2, close: 210 }
      ]
    })
    expect(headline).toEqual({
      price: 210,
      observedMs: week2,
      referenceClose: 200,
      delta: 10,
      changePercent: 5,
      basis: 'period',
      period: '1W',
      derived: false
    })
  })

  it('omits percent honestly on single-day intraday bars without quoteRef (Tier 5)', () => {
    const headline = resolveChartHeadline({
      resolution: '1m',
      source: 'Intraday',
      events: [],
      bars: [
        { timestamp: Date.UTC(2026, 11, 24, 14, 0), close: 100 },
        { timestamp: Date.UTC(2026, 11, 24, 14, 1), close: 101 }
      ]
    })
    expect(headline).toEqual({
      price: 101,
      observedMs: Date.UTC(2026, 11, 24, 14, 1)
    })
    expect(headline?.changePercent).toBeUndefined()
  })

  it('expires stale quoteRef on intraday-only charts and prefers fresher 5m over stale 1m', () => {
    const day20 = Date.UTC(2026, 11, 20)
    const day21 = Date.UTC(2026, 11, 21, 10, 0)
    const day22 = Date.UTC(2026, 11, 22, 10, 0)
    const headline = resolveChartHeadline({
      resolution: '1m',
      source: 'Stale 1m',
      events: [],
      bars: [
        { timestamp: day20, close: 60 },
        { timestamp: Date.UTC(2026, 11, 21, 9, 0), close: 70 }
      ],
      series: {
        '5m': {
          source: 'Fresh 5m',
          events: [],
          bars: [
            { timestamp: day21, close: 80 },
            { timestamp: day22, close: 88 }
          ]
        }
      },
      quoteRef: { referenceClose: 50, basis: 'prev_close', referenceAtMs: day20 }
    })
    expect(headline).toEqual({
      price: 88,
      observedMs: day22,
      referenceClose: 80,
      delta: 8,
      changePercent: 10,
      basis: 'utc_day',
      derived: true
    })
  })
})
