import { expect, it } from 'vitest'
import {
  createStudy,
  patchStudy,
  TaKernel,
  catalog,
  normalizeStudies,
  supportsStudy,
  type StudyInstance
} from './index'
import { ChartParams, type ChartBar } from '../rpc-contract/chart-params'

function bars(values: number[]): ChartBar[] {
  return values.map((close, i) => ({
    timestamp: i * 86400000,
    open: close - 1,
    high: close + 1,
    low: close - 2,
    close,
    volume: i + 1
  }))
}
function last(type: string, values: number[], params: StudyInstance['params'] = {}) {
  const study = createStudy(type, 'study', 'user', { params })
  return new TaKernel(study).reset(bars(values)).at(-1)!
}

it('fits endpoints, Wilder smoothing, volume weights and each ribbon method independently', () => {
  const values = [1, 3, 5, 7]
  expect(last('LINREG_CHANNEL', values, { length: 4 })).toEqual({ basis: 7, upper: 7, lower: 7 })
  expect(last('RMA', values, { length: 3 })).toEqual({ smma: 13 / 3 })
  expect(last('VWMA', values, { length: 4 })).toEqual({ vwma: 5 })
  expect(last('DEMA', [2, 6], { length: 3 })).toEqual({ dema: 5 })
  expect(last('TEMA', [2, 6], { length: 3 })).toEqual({ tema: 5.5 })
  expect(
    last('MA_RIBBON', values, {
      length1: 3,
      length2: 3,
      length3: 3,
      length4: 3,
      method2: 'RMA',
      method3: 'LSMA',
      method4: 'EMA'
    })
  ).toEqual({ ma1: 5, ma2: 13 / 3, ma3: 7, ma4: 5.25 })
})

it('uses prior session highs and lows and only the current open for Woodie pivots', () => {
  const input = bars([10, 14, 20])
  input[1].timestamp = 1000
  const study = createStudy('PIVOT_POINTS', 'pivot', 'user', { params: { method: 'Woodie' } })
  const k = new TaKernel(study)
  expect(k.reset(input)).toEqual([
    {},
    {},
    { pivot: 15.25, r1: 22.5, s1: 15.5, r2: 22.25, s2: 8.25, r3: 29.5, s3: 8.5, r4: 36.5, s4: 1.5 }
  ])
  expect(k.update({ ...input[2], high: 60, close: 40 })[0].row.pivot).toBe(15.25)
})

it('computes independent momentum, volatility and flow windows and resets on missing data', () => {
  expect(last('AROON', [1, 4, 2, 3], { length: 3 }).up).toBeCloseTo(100 / 3)
  expect(last('CMO', [1, 4, 2, 3], { length: 3 }).cmo).toBeCloseTo(100 / 3)
  expect(last('STDDEV', [1, 4, 2, 3], { length: 4 }).stddev).toBeCloseTo(Math.sqrt(1.25))
  expect(last('ADL', [2, 4, 6]).adl).toBeCloseTo(2)
  expect(last('RVOL', [2, 4, 6], { length: 2 }).rvol).toBe(2)
  const study = createStudy('VWMA', 'a', 'user', { params: { length: 2 } })
  expect(supportsStudy(study, { candles: false, volume: false })).toBe(false)
  expect(
    new TaKernel(study).reset(
      [0, 0, null, 1, Number.NaN, 2, 3].map((volume, timestamp) => ({
        timestamp,
        volume,
        close: timestamp
      }))
    )
  ).toEqual([{}, {}, {}, {}, {}, {}, { vwma: 5.6 }])
})

it('replays revised and appended worker rows exactly after a saved layout round trip', () => {
  const prices = bars(Array.from({ length: 155 }, (_, i) => 100 + 15 * Math.sin(i / 5)))
  for (const { type } of catalog) {
    const command = { action: 'study-add', type, layoutRevision: 1 }
    ChartParams.parse({ selector: 'project', objectId: 'LUMA', command })
    const [study] = normalizeStudies(
      JSON.parse(JSON.stringify([createStudy(type, 'test', 'user')]))
    )
    const k = new TaKernel(study, { projectForward: true })
    const output = k.reset(prices.slice(0, -2)).slice()
    const tail = prices.slice(-3)
    for (const bar of [{ ...tail[0], high: 190, close: 190 }, ...tail]) {
      for (const patch of k.update(bar)) {
        output[patch.index] = patch.row
      }
    }
    expect(output, type).toEqual(new TaKernel(study, { projectForward: true }).reset(prices))
    expect(
      output.some((row) => Object.values(row).length > 0),
      type
    ).toBe(true)
    expect(
      output.every((row) => Object.values(row).every(Number.isFinite)),
      type
    ).toBe(true)
  }
})

it('keeps the average identity, inputs and line when changing methods without losing a legacy ribbon', () => {
  const start = createStudy('SMA', 'a', 'user', {
    params: { length: 50, source: 'open', offset: -2 },
    styles: { sma: { lineWidth: 3 } }
  })
  const [saved] = normalizeStudies(JSON.parse(JSON.stringify([patchStudy(start, {}, 'EMA')])))
  expect(saved).toMatchObject({
    id: 'a',
    origin: { type: 'EMA' },
    params: { length: 50, source: 'open', offset: -2 },
    styles: { ema: { lineWidth: 3 } }
  })
  expect(() => patchStudy(normalizeStudies(['EMA'])[0], {}, 'SMA')).toThrow('disable extra lines')
})

it('retracts a provisional reversal back to the last confirmed Zig Zag swing', () => {
  const study = createStudy('ZIGZAG', 'z', 'user')
  const k = new TaKernel(study)
  k.reset(bars([100, 103, 97, 90, 96]))
  expect(k.rows).toEqual([{}, { zigzag: 103 }, { zigzag: 96.5 }, { zigzag: 90 }, { zigzag: 96 }])
  k.update(bars([100, 103, 97, 90, 92])[4])
  expect(k.rows.at(-1)).toEqual({})
})
