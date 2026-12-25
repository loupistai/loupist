import { expect, it } from 'vitest'
import type { ChartView } from '../../../../shared/chart'
import { heikinAshi, priceScale, seriesMode } from './chart-series'
import { barChange } from './chart-viewport'

it('replaces the live Heikin Ashi candle from the last closed seed without changing raw evidence', () => {
  const a = Object.freeze({ timestamp: 0, open: 8, high: 18, low: 6, close: 12 })
  const b = Object.freeze({ timestamp: 1, open: 18, high: 24, low: 17, close: 21 })
  const [seed] = heikinAshi([a])
  expect(seed).toEqual({ timestamp: 0, open: 10, high: 18, low: 6, close: 11 })
  expect(heikinAshi([b], seed)).toEqual([
    { timestamp: 1, open: 10.5, high: 24, low: 10.5, close: 20 }
  ])
  const correction = { ...b, close: 17 }
  expect(heikinAshi([correction], seed)).toEqual([heikinAshi([a, correction])[1]])
  expect(heikinAshi([correction], seed)[0].close).toBe(19)
})

it('keeps partial OHLC, sliced pins and invalid scale domains out of synthetic views', () => {
  expect(seriesMode('heikin', false, false)).toBe('area')
  expect(seriesMode('ohlc', false, false)).toBe('area')
  expect(seriesMode('heikin', true, true)).toBe('candles')
  expect(priceScale('logarithm', [{ timestamp: 0, low: -1, close: 1 }])).toBe('normal')
  expect(priceScale('percentage', [{ timestamp: 0, close: 0 }])).toBe('normal')
  expect(priceScale('logarithm', [{ timestamp: 0, close: 0.01 }])).toBe('logarithm')
})

it('infers tail updates structurally without delta and resets on historical edits', () => {
  const makeView = (bars: ChartView['bars'], revision: number): ChartView => ({
    objectRef: { kind: 'chart', id: 'BTC-USDT' },
    cursor: revision,
    revision,
    source: 'Binance',
    tf: '15m',
    resolution: '1m',
    bars,
    layoutRevision: 1,
    studies: [],
    drawings: [],
    events: []
  })
  const b0 = { timestamp: 0, open: 10, high: 12, low: 9, close: 11, volume: 100 }
  const b1 = { timestamp: 900_000, open: 11, high: 13, low: 10, close: 12, volume: 50 }
  const b1Upd = { timestamp: 900_000, open: 11, high: 14, low: 10, close: 14, volume: 65 }
  const b2 = { timestamp: 1_800_000, open: 14, high: 15, low: 13, close: 15, volume: 20 }
  const prev = makeView([b0, b1], 1)
  expect(barChange(prev, makeView([{ ...b0 }, { ...b1 }], 2))).toBe('same')
  expect(barChange(prev, makeView([{ ...b0 }, b1Upd], 2))).toBe(1)
  expect(barChange(prev, makeView([{ ...b0 }, { ...b1 }, b2], 2))).toBe(2)
  expect(barChange(prev, makeView([{ ...b0, close: 99 }, { ...b1 }], 2))).toBe('reset')
})
