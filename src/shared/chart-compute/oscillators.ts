import type { PlotRow, StudyInstance } from './model'
import { average, trueRange, type Calculate, type Sample } from './rolling'
import { lagged, rolling, rollingAggregate, type Series } from './window'

function extremeIndex(n: number, high: boolean): Series {
  const empty = { n: 0, value: 0, index: Number.NaN }
  const window = rollingAggregate(n + 1, empty, (a, b) => {
    if (!a.n) {
      return b
    }
    if (!b.n) {
      return a
    }
    const best = (high ? a.value > b.value : a.value < b.value) ? a : b
    return { ...best, n: a.n + b.n }
  })
  let index = 0
  return (value, commit) => {
    const peak = window({ value, index, n: 1 }, commit)
    const result = (100 * (n - index + peak.index)) / n
    if (commit) {
      index++
    }
    return result
  }
}

function ultimate(params: StudyInstance['params']): Calculate {
  const windows = [1, 2, 3].map((i) => {
    const n = Number(params[`length${i}`])
    const buying = rolling(n, 'sum')
    const range = rolling(n, 'sum')
    return (pressure: number, span: number, c: boolean) => buying(pressure, c) / range(span, c)
  })
  let previous = Number.NaN
  return (bar, c) => {
    const pressure = bar.close - Math.min(bar.low, previous)
    const span = Math.max(bar.high, previous) - Math.min(bar.low, previous)
    if (c) {
      previous = bar.close
    }
    const [a, b, d] = windows.map((fn) => fn(pressure, span, c))
    return { uo: (100 * (4 * a + 2 * b + d)) / 7 }
  }
}

function vortex(n: number): Calculate {
  const plus = rolling(n, 'sum')
  const minus = rolling(n, 'sum')
  const range = rolling(n, 'sum')
  let last: Sample | undefined
  return (bar, c): PlotRow => {
    const prev = last
    if (c) {
      last = bar
    }
    if (!prev) {
      return {}
    }
    const total = range(trueRange(bar, prev.close), c)
    return {
      plus: plus(Math.abs(bar.high - prev.low), c) / total,
      minus: minus(Math.abs(bar.low - prev.high), c) / total
    }
  }
}

function symmetric(): Series {
  const a = lagged(1),
    b = lagged(2),
    d = lagged(3)
  return (v, c) => (v + 2 * a(v, c) + 2 * b(v, c) + d(v, c)) / 6
}

function vigor(n: number): Calculate {
  const body = symmetric(),
    span = symmetric(),
    signal = symmetric()
  const numerator = rolling(n, 'sum'),
    denominator = rolling(n, 'sum')
  return ({ open, high, low, close }, c) => {
    const rvi = numerator(body(close - open, c), c) / denominator(span(high - low, c), c)
    return { rvi, signal: signal(rvi, c) }
  }
}

function fisherTransform(n: number): Calculate {
  const max = rolling(n, 'high'),
    min = rolling(n, 'low')
  let prior = 0
  let last = Number.NaN
  return ({ source }, c): PlotRow => {
    const low = min(source, c)
    const span = max(source, c) - low
    if (!Number.isFinite(span)) {
      return {}
    }
    const raw = 0.67 * prior + (span ? 0.66 * ((source - low) / span - 0.5) : 0)
    const v = Math.abs(raw) > 0.99 ? Math.sign(raw) * 0.999 : raw
    const fisher = Math.atanh(v) + 0.5 * (last || 0)
    const signal = last
    if (c) {
      prior = v
      last = fisher
    }
    return { fisher, signal }
  }
}

function smoothedChange(slow: number, fast: number): Series {
  const a = average(slow, 'EMA'),
    b = average(fast, 'EMA')
  return (v, c) => b(a(v, c), c)
}

export function rateOfChange(n: number): Series {
  const lag = lagged(n)
  return (value, c) => {
    const prev = lag(value, c)
    return prev ? (100 * (value - prev)) / prev : Number.NaN
  }
}

function knowSureThing(p: StudyInstance['params']): Calculate {
  const parts = [1, 2, 3, 4].map((i) => {
    const roc = rateOfChange(Number(p[`roc${i}`]))
    const smooth = rolling(Number(p[`length${i}`]), 'SMA')
    return (v: number, c: boolean) => i * smooth(roc(v, c), c)
  })
  const signal = rolling(Number(p.signal), 'SMA')
  return ({ source }, c) => {
    const kst = parts.reduce((sum, f) => sum + f(source, c), 0)
    return { kst, signal: signal(kst, c) }
  }
}

export function oscillator({ origin: { type }, params: p }: StudyInstance): Calculate {
  const n = Number(p.length)
  const fast = Number(p.fast),
    slow = Number(p.slow)
  const prev = lagged(1)
  switch (type) {
    case 'AROON':
    case 'AROON_OSC': {
      const highest = extremeIndex(n, true),
        lowest = extremeIndex(n, false)
      return ({ high, low }, c): PlotRow => {
        const up = highest(high, c),
          down = lowest(low, c)
        return type === 'AROON' ? { up, down } : { osc: up - down }
      }
    }
    case 'TRIX': {
      const triple = average(n, 'EMA'),
        double = smoothedChange(n, n)
      const roc = rateOfChange(1)
      const signal = average(Number(p.signal), 'EMA')
      return ({ source }, c) => {
        const trix = roc(triple(double(source, c), c), c)
        return { trix, signal: signal(trix, c) }
      }
    }
    case 'AO': {
      const a = rolling(fast, 'SMA'),
        b = rolling(slow, 'SMA')
      return ({ high, low }, c) => ({ ao: a((high + low) / 2, c) - b((high + low) / 2, c) })
    }
    case 'UO':
      return ultimate(p)
    case 'MOM': {
      const lag = lagged(n)
      return ({ source }, c) => ({ mom: source - lag(source, c) })
    }
    case 'CMO': {
      const net = rolling(n, 'sum'),
        total = rolling(n, 'sum')
      return ({ source }, c) => {
        const diff = source - prev(source, c)
        return { cmo: (100 * net(diff, c)) / total(Math.abs(diff), c) }
      }
    }
    case 'DPO': {
      const lag = lagged(Math.floor(n / 2) + 1)
      const avg = rolling(n, 'SMA')
      return ({ source }, c) => ({ dpo: source - lag(avg(source, c), c) })
    }
    case 'TSI': {
      const num = smoothedChange(slow, fast),
        den = smoothedChange(slow, fast)
      const signal = average(Number(p.signal), 'EMA')
      return ({ source }, c) => {
        const diff = source - prev(source, c)
        const tsi = (100 * num(diff, c)) / den(Math.abs(diff), c)
        return { tsi, signal: signal(tsi, c) }
      }
    }
    case 'FISHER':
      return fisherTransform(n)
    case 'COPPOCK': {
      const short = rateOfChange(fast),
        long = rateOfChange(slow),
        smooth = rolling(n, 'WMA')
      return ({ source }, c) => ({ coppock: smooth(short(source, c) + long(source, c), c) })
    }
    case 'BOP':
      return ({ close, open, high, low }) => ({
        bop: high === low ? 0 : (close - open) / (high - low)
      })
    case 'VORTEX':
      return vortex(n)
    case 'KST':
      return knowSureThing(p)
    case 'ELDER_RAY': {
      const avg = average(n, 'EMA')
      return ({ close, high, low }, c) => {
        const basis = avg(close, c)
        return { bull: high - basis, bear: low - basis }
      }
    }
    case 'RVI':
      return vigor(n)
    default:
      throw new Error('Unknown oscillator')
  }
}
