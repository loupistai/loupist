import type { ChartBar } from './rpc-contract/chart-params'
type Missing = { candles: number; volume: number; nonpositiveLow: number; nonpositiveClose: number }
const counts = new WeakMap<ChartBar[], Missing>()

export function barCounts(bars: ChartBar[], prior?: ChartBar[]) {
  const known = counts.get(bars)
  if (known) {
    return known
  }
  const count: Missing = { candles: 0, volume: 0, nonpositiveLow: 0, nonpositiveClose: 0 }
  function include(bar: ChartBar, weight: number) {
    if (bar.open == null || bar.high == null || bar.low == null) {
      count.candles += weight
    }
    if (bar.volume == null) {
      count.volume += weight
    }
    if ((bar.low ?? bar.close) <= 0) {
      count.nonpositiveLow += weight
    }
    if (bar.close <= 0) {
      count.nonpositiveClose += weight
    }
  }
  // The prior version is supplied only for a contiguous tail, never a correction.
  let from = 0
  if (prior?.length && bars.length && bars !== prior) {
    Object.assign(count, barCounts(prior))
    let drop = 0
    while (drop < prior.length && prior[drop].timestamp < bars[0].timestamp) {
      include(prior[drop++], -1)
    }
    from = Math.max(0, prior.length - drop - 1)
    if (drop < prior.length) {
      include(prior.at(-1)!, -1)
    }
    if (from) {
      include(prior[drop], -1)
      include(bars[0], 1)
    }
  }
  for (let i = from; i < bars.length; i++) {
    include(bars[i], 1)
  }
  counts.set(bars, count)
  return count
}

export type ChartCoverage = { candles: boolean; volume: boolean }
export function chartCoverage(bars: ChartBar[], prior?: ChartBar[]): ChartCoverage {
  const missing = barCounts(bars, prior)
  return { candles: !!bars.length && !missing.candles, volume: !!bars.length && !missing.volume }
}
