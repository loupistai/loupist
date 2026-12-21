import { movingAverage, regression } from './averages'
import { rolling } from './window'
import type { PlotRow, StudyInstance } from './model'
import { atr, average, type Calculate, type Sample } from './rolling'

type Inputs = StudyInstance['params']

export function bands(instance: StudyInstance): Calculate {
  const {
    origin: { type },
    params: p
  } = instance
  const n = Number(p.length)
  const factor = Number(p.multiplier)
  if (type === 'ENVELOPES') {
    const avg = movingAverage(n, p.method)
    const pct = Number(p.percent) / 100
    return ({ source }, commit) => {
      const basis = avg(source, commit)
      const width = Math.abs(basis) * pct
      return { basis, upper: basis + width, lower: basis - width }
    }
  }
  if (type === 'LINREG_CHANNEL') {
    const avg = regression(n)
    const mean = rolling(n, 'SMA')
    const varianceOf = rolling(n, 'variance')
    return ({ source }, commit) => {
      const basis = avg(source, commit)
      const variance = varianceOf(source, commit)
      const explained =
        n === 1 ? 0 : ((basis - mean(source, commit)) ** 2 * (n + 1)) / (3 * (n - 1))
      const width = factor * Math.sqrt(Math.max(0, variance - explained))
      return { basis, upper: basis + width, lower: basis - width }
    }
  }
  if (type === 'DC' || type === 'PRICE_CHANNEL') {
    let previous: PlotRow = {}
    const highest = rolling(n, 'high')
    const lowest = rolling(n, 'low')
    return ({ high, low }, commit): PlotRow => {
      const upper = highest(high, commit)
      const lower = lowest(low, commit)
      const row = { basis: (upper + lower) / 2, upper, lower }
      const result = type === 'PRICE_CHANNEL' ? previous : row
      if (commit) {
        previous = row
      }
      return result
    }
  }
  const line = average(n, type === 'KC' ? 'EMA' : p.basis)
  const deviation = type === 'KC' ? atr(Number(p.atrLength)) : standardDeviation(n)
  return (bar, commit): PlotRow => {
    const basis = line(bar.source, commit)
    const width = factor * deviation(bar, commit)
    return type === 'BBW'
      ? { bbw: basis === 0 ? Number.NaN : (200 * width) / basis }
      : { basis, upper: basis + width, lower: basis - width }
  }
}

function standardDeviation(n: number) {
  const deviation = rolling(n, 'deviation')
  return (bar: Sample, commit: boolean) => deviation(bar.source, commit)
}

function midpoint(n: number) {
  const max = rolling(n, 'high')
  const min = rolling(n, 'low')
  return (bar: Sample, commit: boolean) => (max(bar.high, commit) + min(bar.low, commit)) / 2
}

export function ichimoku(p: Inputs): Calculate {
  const conversionLine = midpoint(Number(p.conversion))
  const baseLine = midpoint(Number(p.base))
  const span = midpoint(Number(p.spanB))
  return (bar, commit): PlotRow => {
    const conversion = conversionLine(bar, commit)
    const base = baseLine(bar, commit)
    return {
      conversion,
      base,
      lagging: bar.close,
      spanA: (conversion + base) / 2,
      spanB: span(bar, commit)
    }
  }
}

export function supertrend(p: Inputs): Calculate {
  const range = atr(Number(p.atrLength))
  const factor = Number(p.factor)
  let previousUpper = Number.NaN
  let previousLower = Number.NaN
  let previousClose = Number.NaN
  let wasUp = false
  return (bar, commit): PlotRow => {
    const width = factor * range(bar, commit)
    if (!Number.isFinite(width)) {
      return {}
    }
    const center = (bar.high + bar.low) / 2
    const upper =
      previousClose <= previousUpper ? Math.min(center + width, previousUpper) : center + width
    const lower =
      previousClose >= previousLower ? Math.max(center - width, previousLower) : center - width
    const up = Number.isFinite(previousClose) && (wasUp ? bar.close >= lower : bar.close > upper)
    if (commit) {
      previousClose = bar.close
      previousUpper = upper
      previousLower = lower
      wasUp = up
    }
    return { middle: (bar.open + bar.close) / 2, [up ? 'up' : 'down']: up ? lower : upper }
  }
}

type SarState = { rising: boolean; extreme: number; sar: number; rate: number }
export function parabolic(p: Inputs): Calculate {
  const start = Number(p.start)
  const maximum = Number(p.maximum)
  const step = Number(p.increment)
  let state: SarState | undefined
  let previous: Sample | undefined
  let earlier: Sample | undefined
  return (bar, commit): PlotRow => {
    if (!previous) {
      if (commit) {
        previous = bar
      }
      return {}
    }
    const higher = bar.close > previous.close
    let { rising, extreme, sar, rate } = state ?? {
      rising: higher,
      extreme: higher ? bar.high : bar.low,
      sar: higher ? previous.low : previous.high,
      rate: start
    }
    sar += rate * (extreme - sar)
    if (rising ? sar > bar.low : sar < bar.high) {
      sar = rising ? Math.max(bar.high, extreme) : Math.min(bar.low, extreme)
      rising = !rising
      extreme = rising ? bar.high : bar.low
      rate = start
    } else if (rising ? bar.high > extreme : bar.low < extreme) {
      extreme = rising ? bar.high : bar.low
      rate = Math.min(rate + step, maximum)
    }
    sar = rising
      ? Math.min(sar, previous.low, earlier?.low ?? previous.low)
      : Math.max(sar, previous.high, earlier?.high ?? previous.high)
    if (commit) {
      earlier = previous
      previous = bar
      state = { rising, extreme, sar, rate }
    }
    return { sar }
  }
}
