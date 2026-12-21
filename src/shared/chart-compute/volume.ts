import { rolling } from './window'
import { bucket } from '../chart'
import type { PlotRow, StudyInstance } from './model'
import { average, type Calculate } from './rolling'

type Inputs = StudyInstance['params']

export function vwap(p: Inputs): Calculate {
  const interval = p.anchor === 'Week' ? '1W' : p.anchor === 'Month' ? '1M' : '1D'
  let anchor = Number.NaN
  let accumulated = 0
  let mean = 0
  let squares = 0
  return ({ timestamp, source, volume }, commit): PlotRow => {
    const key = bucket(timestamp, interval)
    const reset = key !== anchor
    const weight = (reset ? 0 : accumulated) + volume
    const prior = reset || !accumulated ? source : mean
    const center = weight ? prior + (source - prior) * (volume / weight) : source
    const variance = (reset ? 0 : squares) + volume * (source - prior) * (source - center)
    if (commit) {
      anchor = key
      accumulated = weight
      mean = center
      squares = variance
    }
    if (!weight) {
      return {}
    }
    const row: PlotRow = { vwap: center }
    const std = Math.sqrt(Math.max(0, variance) / weight)
    for (let i = 1; i <= Number(p.bands); i++) {
      row[`upper${i}`] = center + i * std
      row[`lower${i}`] = center - i * std
    }
    return row
  }
}

export function obv(p: Inputs): Calculate {
  const smooth = average(Number(p.smoothing), p.method)
  let previous = Number.NaN
  let total = 0
  return ({ close, volume }, commit) => {
    const value = Number.isFinite(previous) ? total + Math.sign(close - previous) * volume : 0
    if (commit) {
      previous = close
      total = value
    }
    return { obv: value, signal: smooth(value, commit) }
  }
}

export function cmf(n: number): Calculate {
  const flow = rolling(n, 'sum')
  const volumes = rolling(n, 'sum')
  return ({ high, low, close, volume }, commit) => {
    const ratio = high === low ? 0 : (close - low - (high - close)) / (high - low)
    const amount = flow(ratio * volume, commit)
    const total = volumes(volume, commit)
    return { cmf: total ? amount / total : Number.NaN }
  }
}

export function mfi(n: number): Calculate {
  const positive = rolling(n, 'sum')
  const negative = rolling(n, 'sum')
  let previous = Number.NaN
  return ({ source, volume }, commit): PlotRow => {
    const prior = previous
    if (commit) {
      previous = source
    }
    if (!Number.isFinite(prior)) {
      return {}
    }
    const amount = source * volume
    const up = positive(source > prior ? amount : 0, commit)
    const down = negative(source < prior ? amount : 0, commit)
    return { mfi: up + down === 0 ? Number.NaN : (100 * up) / (up + down) }
  }
}

function accumulation(): Calculate {
  let total = 0
  return ({ high, low, close, volume }, commit) => {
    const adl =
      total + (high === low ? 0 : (volume * (close - low - (high - close))) / (high - low))
    if (commit) {
      total = adl
    }
    return { adl }
  }
}

function volumeForce(): Calculate {
  let last = Number.NaN
  let priorRange = 0
  let trend = 0
  let cumulative = 0
  return ({ high, low, close, volume }, commit) => {
    const sum = high + low + close
    const direction = sum > last ? 1 : -1
    const dm = high - low
    const cm = (direction === trend ? cumulative : priorRange) + dm
    const force = cm ? volume * Math.abs(2 * (dm / cm - 1)) * direction * 100 : 0
    if (commit) {
      last = sum
      priorRange = dm
      trend = direction
      cumulative = cm
    }
    return { force }
  }
}

function volumeIndex(type: 'NVI' | 'PVI' | 'PVT'): Calculate {
  let last = Number.NaN
  let priorVolume = Number.NaN
  let total = type === 'PVT' ? 0 : 1000
  const key = type.toLowerCase()
  return ({ volume, close }, commit) => {
    const active = type === 'PVT' || (type === 'PVI' ? volume > priorVolume : volume < priorVolume)
    const next =
      active && last ? total + ((type === 'PVT' ? volume : total) * (close - last)) / last : total
    if (commit) {
      total = next
      last = close
      priorVolume = volume
    }
    return { [key]: next }
  }
}

export function volumeStudy({ origin: { type }, params: p }: StudyInstance): Calculate {
  const n = Number(p.length)
  switch (type) {
    case 'ADL':
      return accumulation()
    case 'PVT':
    case 'PVI':
    case 'NVI':
      return volumeIndex(type)
    case 'FORCE_INDEX': {
      const smooth = average(n, 'EMA')
      let prev = Number.NaN
      return ({ volume, source }, c) => {
        const force = smooth(volume * (source - prev), c)
        if (c) {
          prev = source
        }
        return { force }
      }
    }
    case 'EOM': {
      let last = Number.NaN
      const avg = rolling(n, 'SMA')
      return ({ high, low, volume }, c) => {
        const mid = (high + low) / 2
        const distance = mid - last
        if (c) {
          last = mid
        }
        return { eom: avg(volume ? (1e8 * distance * (high - low)) / volume : Number.NaN, c) }
      }
    }
    case 'RVOL': {
      const mean = rolling(n, 'SMA')
      let previous = Number.NaN
      return ({ volume }, c) => {
        const rvol = volume / previous
        if (c) {
          previous = mean(volume, true)
        }
        return { rvol }
      }
    }
    case 'KLINGER':
    case 'VOL_OSC':
    case 'CHAIKIN_OSC': {
      const fast = average(Number(p.fast), 'EMA')
      const slow = average(Number(p.slow), 'EMA')
      const signal = average(Number(p.signal), 'EMA')
      const adl = accumulation()
      const force = volumeForce()
      return (bar, c): PlotRow => {
        const value =
          type === 'KLINGER'
            ? force(bar, c).force
            : type === 'CHAIKIN_OSC'
              ? adl(bar, c).adl
              : bar.volume
        const base = slow(value, c)
        const osc = fast(value, c) - base
        if (type === 'KLINGER') {
          return { klinger: osc, signal: signal(osc, c) }
        }
        return { osc: type === 'VOL_OSC' ? (100 * osc) / base : osc }
      }
    }
    default:
      throw new Error('Unknown volume indicator')
  }
}
