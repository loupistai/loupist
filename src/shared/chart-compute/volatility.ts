import { regression } from './averages'
import type { PlotRow, StudyInstance } from './model'
import { rateOfChange } from './oscillators'
import { atr, average, trueRange, type Calculate } from './rolling'
import { lagged, rolling } from './window'

function squeeze(n: number, bb: number, kc: number): Calculate {
  const upper = rolling(n, 'high'),
    lower = rolling(n, 'low')
  const basis = rolling(n, 'SMA'),
    deviation = rolling(n, 'deviation')
  const width = atr(n, 'SMA')
  const fit = regression(n)
  return (bar, c): PlotRow => {
    const mid = (upper(bar.high, c) + lower(bar.low, c)) / 2
    const center = basis(bar.close, c)
    const momentum = fit(bar.close - (mid + center) / 2, c)
    return bb * deviation(bar.close, c) < kc * width(bar, c)
      ? { momentum, squeeze: 0 }
      : { momentum }
  }
}

export function volatility({ origin: { type }, params: p }: StudyInstance): Calculate {
  const n = Number(p.length)
  switch (type) {
    case 'HV': {
      const prev = lagged(1)
      const sd = rolling(n, 'deviation')
      return ({ source }, c) => {
        const prior = prev(source, c)
        const change = prior > 0 && source > 0 ? Math.log(source / prior) : Number.NaN
        return { hv: 100 * sd(change, c) * Math.sqrt(Number(p.annualization)) }
      }
    }
    case 'STDDEV': {
      const sd = rolling(n, 'deviation')
      return ({ source }, c) => ({ stddev: sd(source, c) })
    }
    case 'CHOP': {
      const upper = rolling(n, 'high'),
        lower = rolling(n, 'low'),
        sum = rolling(n, 'sum')
      const prior = lagged(1)
      return (bar, c) => {
        const total = sum(trueRange(bar, prior(bar.close, c)), c)
        const span = upper(bar.high, c) - lower(bar.low, c)
        return { chop: (100 * Math.log(total / span)) / Math.log(n) }
      }
    }
    case 'NATR': {
      const range = atr(n)
      return (bar, c) => ({ natr: (100 * range(bar, c)) / bar.close })
    }
    case 'MASS_INDEX': {
      const a = average(Number(p.smoothing), 'EMA'),
        b = average(Number(p.smoothing), 'EMA')
      const sum = rolling(n, 'sum')
      return ({ high, low }, c) => {
        const first = a(high - low, c)
        return { mass: sum(first / b(first, c), c) }
      }
    }
    case 'ULCER': {
      const max = rolling(n, 'high'),
        avg = rolling(n, 'SMA')
      return ({ source }, c) => {
        const peak = max(source, c)
        return { ulcer: Math.sqrt(avg(((100 * (source - peak)) / peak) ** 2, c)) }
      }
    }
    case 'CHAIKIN_VOL': {
      const avg = average(Number(p.smoothing), 'EMA'),
        change = rateOfChange(n)
      return ({ high, low }, c) => ({ volatility: change(avg(high - low, c), c) })
    }
    case 'SQUEEZE':
      return squeeze(n, Number(p.multiplier), Number(p.kc))
    default:
      throw new Error('Unknown volatility indicator')
  }
}
