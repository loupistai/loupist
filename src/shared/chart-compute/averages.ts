import { LoupistDomainError } from '../loupist/domain-error'
import type { PlotRow, StudyInstance, StudyValue } from './model'
import { average, type Calculate } from './rolling'
import { lagged, rolling, type Series } from './window'

type Inputs = StudyInstance['params']

// The fitted endpoint at x = n - 1 is 3 WMA - 2 SMA.
export function regression(n: number): Series {
  const mean = rolling(n, 'SMA')
  const weighted = rolling(n, 'WMA')
  return (v, c) => 3 * weighted(v, c) - 2 * mean(v, c)
}

function alma(n: number, p: Inputs): Series {
  const center = Number(p.center) * (n - 1)
  const width = n / Number(p.sigma)
  const exponents = Array.from({ length: n }, (_, i) => -0.5 * ((i - center) / width) ** 2)
  const max = Math.max(...exponents)
  const weights = exponents.map((x) => Math.exp(x - max))
  const sum = weights.reduce((a, b) => a + b, 0)
  const ring = new Float64Array(n)
  let index = 0
  return (value, commit) => {
    let result = Number.NaN
    if (index >= n - 1) {
      let total = weights[n - 1] * value
      for (let i = 0; i < n - 1; i++) {
        total += weights[i] * ring[(index + 1 + i) % n]
      }
      result = total / sum
    }
    if (commit) {
      ring[index++ % n] = value
    }
    return result
  }
}

function kaufman(n: number, p: Inputs): Series {
  const fast = 2 / (Number(p.fast) + 1)
  const slow = 2 / (Number(p.slow) + 1)
  const lag = lagged(n)
  const moves = rolling(n, 'sum')
  let prev = Number.NaN
  let last = Number.NaN
  return (value, commit) => {
    const change = Math.abs(value - lag(value, commit))
    const path = moves(Math.abs(value - prev), commit)
    const rate = (slow + (fast - slow) * (path === 0 ? 0 : change / path)) ** 2
    const next = last + rate * (value - last)
    if (commit) {
      last = Number.isFinite(next) ? next : value
      prev = value
    }
    return next
  }
}

export function movingAverage(n: number, method: StudyValue, p: Inputs = {}): Series {
  if (typeof method !== 'string') {
    throw new LoupistDomainError('Invalid moving average method')
  }
  switch (method) {
    case 'ALMA':
      return alma(n, p)
    case 'KAMA':
      return kaufman(n, p)
    case 'SMMA':
      return average(n, 'RMA')
    case 'LSMA':
      return regression(n)
    case 'MCGINLEY': {
      let last = 0
      return (value, commit) => {
        const next = last && value ? last + (value - last) / (n * (value / last) ** 4) : value
        if (commit) {
          last = Number.isFinite(next) ? next : value
        }
        return next
      }
    }
    case 'HMA': {
      const half = average(Math.max(1, Math.floor(n / 2)), 'WMA')
      const full = average(n, 'WMA')
      const hull = average(Math.round(Math.sqrt(n)), 'WMA')
      return (v, c) => hull(2 * half(v, c) - full(v, c), c)
    }
    case 'DEMA':
    case 'TEMA': {
      const first = average(n, 'EMA')
      const second = average(n, 'EMA')
      const third = average(n, 'EMA')
      return (value, commit) => {
        const a = first(value, commit)
        const b = second(a, commit)
        return method === 'DEMA' ? 2 * a - b : 3 * (a - b) + third(b, commit)
      }
    }
    default:
      return average(n, method)
  }
}

export function averages(instance: StudyInstance): Calculate {
  const {
    origin: { type },
    params: p
  } = instance
  const n = Number(p.length)
  if (type === 'VWMA') {
    const amount = rolling(n, 'sum')
    const weight = rolling(n, 'sum')
    return ({ source, volume }, commit) => ({
      vwma: amount(source * volume, commit) / weight(volume, commit)
    })
  }
  if (type === 'ALLIGATOR') {
    const [jaw, teeth, lips] = [1, 2, 3].map((i) => average(Number(p[`length${i}`]), 'RMA'))
    return ({ source }, c) => ({
      jaw: jaw(source, c),
      teeth: teeth(source, c),
      lips: lips(source, c)
    })
  }
  if (type === 'MA_RIBBON') {
    const lines = [1, 2, 3, 4].map((i) => movingAverage(Number(p[`length${i}`]), p[`method${i}`]))
    return ({ source }, commit) => {
      const row: PlotRow = {}
      lines.forEach((line, i) => {
        row[`ma${i + 1}`] = line(source, commit)
      })
      return row
    }
  }
  if (type === 'EMA' || type === 'VOL') {
    const [a, b, c] = [n, Number(p.length2), Number(p.length3)].map((length) =>
      average(length, type === 'EMA' ? 'EMA' : 'SMA', p.seed === 'SMA')
    )
    return ({ source, volume }, commit): PlotRow =>
      type === 'VOL'
        ? { volume, ma1: a(volume, commit), ma2: b(volume, commit), ma3: c(volume, commit) }
        : { ema: a(source, commit), ema2: b(source, commit), ema3: c(source, commit) }
  }
  const line = movingAverage(n, type, p)
  const key = type.toLowerCase()
  return ({ source }, commit) => ({ [key]: line(source, commit) })
}
