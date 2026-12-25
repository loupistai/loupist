import { describe, expect, it } from 'vitest'
import { bucket, resolveChartSeries, stitchBaseBars } from './chart-series-resolve'

describe('chart-series-resolve', () => {
  it('keeps KST NXT pre-market and ET post-market in the correct session day without shifting 1D bars', () => {
    // 2026-12-23T23:05:00Z = 2026-12-24 08:05 KST
    const kstPre = Date.UTC(2026, 11, 23, 23, 5)
    expect(bucket(kstPre, '1D', 'Asia/Seoul')).toBe(Date.UTC(2026, 11, 24))
    expect(bucket(kstPre, '1D')).toBe(Date.UTC(2026, 11, 23))

    // 2026-12-22T00:30:00Z = 2026-12-21 19:30 EST
    const estPost = Date.UTC(2026, 11, 22, 0, 30)
    expect(bucket(estPost, '1D', 'America/New_York')).toBe(Date.UTC(2026, 11, 21))

    // Already-canonical Monday 1D bar under America/New_York must stay on Monday when rolling to 1W.
    const monday = Date.UTC(2026, 11, 21)
    const resolved = resolveChartSeries(
      {
        resolution: '1D',
        sessionTimezone: 'America/New_York',
        source: 'US Daily',
        events: [],
        bars: [{ timestamp: monday, open: 10, high: 12, low: 9, close: 11, volume: 100 }]
      },
      '1W'
    )
    expect(resolved.bars[0].timestamp).toBe(monday)
  })

  it('stitches forming 1m tail into 1D/1W/1M without double-counting volume and ignores stale 1m', () => {
    const dec23 = Date.UTC(2026, 11, 23)
    const dec24 = Date.UTC(2026, 11, 24)
    const baseDaily = [
      { timestamp: dec23, open: 100, high: 105, low: 99, close: 102, volume: 1000 },
      { timestamp: dec24, open: 102, high: 104, low: 101, close: 103, volume: 500 }
    ]
    const sameDayFiner = [
      {
        timestamp: Date.UTC(2026, 11, 24, 1, 0),
        open: 102,
        high: 103,
        low: 101,
        close: 103,
        volume: 300
      },
      {
        timestamp: Date.UTC(2026, 11, 24, 1, 1),
        open: 103,
        high: 108,
        low: 102,
        close: 107,
        volume: 100
      }
    ]
    const updated = stitchBaseBars(baseDaily, '1D', sameDayFiner, '1m')
    expect(updated.stitched).toBe(true)
    expect(updated.bars).toEqual([
      baseDaily[0],
      { timestamp: dec24, open: 102, high: 108, low: 101, close: 107, volume: 500 }
    ])

    const dec25 = Date.UTC(2026, 11, 25)
    const nextDayFiner = [
      {
        timestamp: Date.UTC(2026, 11, 25, 0, 1),
        open: 107,
        high: 112,
        low: 106,
        close: 110,
        volume: 200
      },
      {
        timestamp: Date.UTC(2026, 11, 25, 0, 2),
        open: 110,
        high: 111,
        low: 109,
        close: 111,
        volume: 150
      }
    ]
    const appended = resolveChartSeries(
      {
        resolution: '1m',
        source: 'Live 1m',
        events: [{ eventDate: '2026-12-25', publishedAt: null, text: 'Update' }],
        bars: nextDayFiner,
        series: {
          '1D': {
            source: 'Daily',
            events: [
              { eventDate: '2026-12-23', publishedAt: null, text: 'Earnings' },
              { eventDate: '2026-12-25', publishedAt: null, text: 'Update' }
            ],
            bars: baseDaily
          }
        }
      },
      '1D'
    )
    expect(appended.stitched).toBe(true)
    expect(appended.bars.at(-1)).toEqual({
      timestamp: dec25,
      open: 107,
      high: 112,
      low: 106,
      close: 111,
      volume: 350
    })
    expect(appended.events).toEqual([
      { eventDate: '2026-12-23', publishedAt: null, text: 'Earnings' },
      { eventDate: '2026-12-25', publishedAt: null, text: 'Update' }
    ])

    // Stale 1m ending before latest 1D settlement must not overwrite or stitch.
    const stale = stitchBaseBars(
      baseDaily,
      '1D',
      [{ timestamp: Date.UTC(2026, 11, 23, 2, 0), close: 50 }],
      '1m'
    )
    expect(stale.stitched).toBe(false)
    expect(stale.bars).toBe(baseDaily)
  })

  it('merges overlapping final base bucket on rollover, preserves unknown partial OHLC, and prefers fresher 5m over stale 1m', () => {
    const day1 = Date.UTC(2026, 11, 21)
    const day2 = Date.UTC(2026, 11, 22)
    const rollover = stitchBaseBars(
      [{ timestamp: day1, close: 100 }],
      '1D',
      [
        { timestamp: Date.UTC(2026, 11, 21, 10, 0), close: 110 },
        { timestamp: Date.UTC(2026, 11, 22, 10, 0), close: 121 }
      ],
      '1m'
    )
    expect(rollover.bars).toEqual([
      { timestamp: day1, close: 110, volume: null },
      { timestamp: day2, close: 121 }
    ])

    // Missing base open + base high 103 with finer open 110 must not emit invalid { open: 110, high: 103 }.
    const partial = stitchBaseBars(
      [{ timestamp: day1, high: 103, close: 102 }],
      '1D',
      [{ timestamp: Date.UTC(2026, 11, 21, 10, 0), open: 110, close: 102 }],
      '1m'
    )
    expect(partial.bars[0]).toEqual({ timestamp: day1, close: 102, volume: null })
    expect(partial.bars[0].open).toBeUndefined()
    expect(partial.bars[0].high).toBeUndefined()

    const fresher = resolveChartSeries(
      {
        resolution: '1m',
        source: 'Stale 1m',
        events: [],
        bars: [{ timestamp: Date.UTC(2026, 11, 21, 9, 0), close: 70 }],
        series: {
          '5m': {
            source: 'Fresh 5m',
            events: [],
            bars: [{ timestamp: Date.UTC(2026, 11, 21, 10, 0), close: 80 }]
          },
          '1D': {
            source: 'Daily',
            events: [],
            bars: [{ timestamp: day1, close: 60 }]
          }
        }
      },
      '1D'
    )
    expect(fresher.stitchedFrom).toBe('5m')
    expect(fresher.bars[0].close).toBe(80)
  })
})
