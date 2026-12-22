import { expect, it } from 'vitest'
import { compileScript, createScriptKernel, scriptDiagnostic } from './index'

function bar(close: number, timestamp: number) {
  return { timestamp, close }
}

function rejected(body: string) {
  try {
    compileScript(`study("Test")\n${body}`)
  } catch (error) {
    return scriptDiagnostic(error)
  }
  throw new Error('Expected the compiler to reject this study')
}

it('keeps host capabilities and prototype paths outside the language, even in inactive code', () => {
  expect(rejected('plot(false ? process.pid : 0)')).toMatchObject({
    code: 'UNSUPPORTED_FEATURE',
    line: 2,
    col: 14
  })
  expect(rejected('plot(close.constructor)')).toMatchObject({
    code: 'UNSUPPORTED_FEATURE',
    line: 2,
    col: 12
  })
  expect(rejected('plot(close, key="__proto__")').code).toBe('INVALID_INPUT')
  expect(rejected('plot(request.security("Other", "1D", close))')).toMatchObject({
    code: 'UNSUPPORTED_FEATURE',
    line: 2,
    col: 6
  })
  expect(rejected('strategy.entry("Other", true)').code).toBe('UNSUPPORTED_FEATURE')
})

it('bounds function expansion and rolling storage before allocating histories', () => {
  const calls = Array.from({ length: 12 }, (_, i) => `f${i + 1}(x)=>f${i}(x)+f${i}(x)`)
  expect(rejected(['f0(x)=>x', ...calls, 'plot(f12(close))'].join('\n')).code).toBe(
    'LIMIT_EXCEEDED'
  )
  expect(rejected('f(x)=>f(x)\nplot(f(close))').code).toBe('UNSUPPORTED_FEATURE')
  const windows = Array.from({ length: 32 }, () => 'plot(ta.correlation(close, open, 10000))')
  expect(rejected(windows.join('\n')).code).toBe('LIMIT_EXCEEDED')
  expect(rejected('plot(close[-1])').code).toBe('INVALID_INPUT')
})

it('charges loop back edges even when the body folds to a constant', () => {
  const kernel = createScriptKernel(`study("Bounded")
while true
    x=1
plot(close)`)
  expect(() => kernel.reset([bar(1, 0)])).toThrow(/GAS_LIMIT at 2:1/)
})

it('can replace a failed provisional bar without advancing the committed state', () => {
  const source = `study("Correction")
avg = ta.sma(close, 2)
if close < 5
    while true
        x = 0
plot(avg, key="avg")`
  const live = createScriptKernel(source)
  live.reset([6, 6].map(bar))
  expect(() => live.update(bar(4, 1))).toThrow(/GAS_LIMIT/)
  expect(() => live.update(bar(7, 2))).toThrow(/RUNTIME_ERROR/)
  expect(live.update(bar(5, 1))).toEqual([{ index: 1, row: { avg: 5.5 } }])
  expect(() => live.update(bar(4, 2))).toThrow(/GAS_LIMIT/)
  expect(live.update(bar(7, 2))).toEqual([{ index: 2, row: { avg: 6 } }])
  const fresh = createScriptKernel(source)
  expect(() => fresh.reset([6, 5, 4].map(bar))).toThrow(/GAS_LIMIT/)
  fresh.update(bar(7, 2))
  expect(fresh.rows).toEqual([{}, { avg: 5.5 }, { avg: 6 }])
  expect(live.opsUsed).toBe(fresh.opsUsed)
})

it('keeps price names immutable and prevents a later assignment changing a prior output type', () => {
  expect(rejected('x=0\nfor close = 0 to 2\n    x:=x+close\nplot(x)')).toMatchObject({
    code: 'TYPE_ERROR',
    line: 3,
    col: 5
  })
  expect(rejected('var x=na\nplot(x)\nx:=color.blue').code).toBe('TYPE_ERROR')
  expect(rejected('var float x=na\nplot(x)\nx:="secret"').code).toBe('TYPE_ERROR')
  expect(rejected('int x=na\nbarcolor(x)').code).toBe('TYPE_ERROR')
})

it('initializes a branch-local variable on its first committed use and preserves totals across gaps', () => {
  const source = `study("Accumulation")
n = input.int(2)
change() =>
    n = 0
    if close >= 20
        var initial = close
        n := close - initial
    n
plot(ta.cum(close >= 20 ? change() : na), key="sum")
plot(ta.sma(close, n), key="average")`
  const live = createScriptKernel(source)
  live.reset([10, 40].map(bar))
  live.update(bar(20, 1))
  live.update(bar(30, 2))
  live.update(bar(10, 3))
  live.update(bar(25, 4))
  expect(live.rows).toEqual([
    {},
    { sum: 0, average: 15 },
    { sum: 10, average: 25 },
    { average: 20 },
    { sum: 15, average: 17.5 }
  ])
})

it('commits final mutable and rolling values only once when a live bar is rewritten', () => {
  const source = `indicator("Distance")
n = input.int(3, key="length", minval=1)
distance(x, period) => x - ta.sma(x, period)
var float total = na
for i = 0 to 1
    total := nz(total) + nz(close[i])
gap = distance(close, n)
if gap > 0
    total := total + 1
plot(total, key="sum")
plot(total[1], key="prior")
plot(gap, key="gap")
signal(ta.crossover(gap, 0), "Cross", key="cross")`
  const live = createScriptKernel(source, { length: 2 })
  live.reset([10, 12, 11].map(bar))
  live.update(bar(13, 2))
  live.update(bar(9, 2))
  live.update(bar(12, 3))
  const expected = [
    { sum: 10 },
    { sum: 33, prior: 10, gap: 1 },
    { sum: 54, prior: 33, gap: -1.5 },
    { sum: 76, prior: 54, gap: 1.5, cross: 1 }
  ]
  const batch = createScriptKernel(source, { length: 2 })
  expect(live.rows).toEqual(expected)
  expect(batch.reset([10, 12, 9, 12].map(bar))).toEqual(expected)
  expect(live.opsUsed).toBe(batch.opsUsed)
})

it('evicts old covariance when a rolling window goes flat', () => {
  const kernel = createScriptKernel(
    'study("Correlation")\nplot(ta.correlation(close,open,2),key="r")'
  )
  const rows = kernel.reset(
    [1e12, 0.3, 0.3].map((close, timestamp) => ({ timestamp, close, open: timestamp }))
  )
  expect(rows[2]).toEqual({})
  expect(kernel.update({ timestamp: 2, close: 0.9, open: 2 })[0].row.r).toBeCloseTo(1, 14)
})

it('preserves the exact logarithm and exponential samples used in saved observations', () => {
  const kernel = createScriptKernel(`study("Samples")
plot(math.log(close),key="natural")
plot(math.log10(close),key="decimal")
plot(math.exp(close),key="exp")`)
  expect(kernel.reset([bar(0.7007913395766129, 0)])).toEqual([
    {
      natural: -0.3555450973463992,
      decimal: -0.15441127384529568,
      exp: 2.015346900376186
    }
  ])
})

it('scales the history budget for bounded studies spanning a hundred thousand bars', () => {
  const kernel = createScriptKernel(
    'study("History")\nx = 0\nwhile x < 40\n    x := x + 1\nplot(x, key="n")'
  )
  const rows = kernel.reset(Array.from({ length: 100_000 }, (_, i) => bar(1, i)))
  expect(rows.at(-1)).toEqual({ n: 40 })
  expect(kernel.opsUsed).toBeGreaterThan(20_000_000)
})
