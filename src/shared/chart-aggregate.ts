import { replaceChartTail } from './chart-buffer'
import { addToBucket, aggregate, bucket } from './chart-time'
import type { ChartBar, Timeframe } from './rpc-contract/chart-params'

type Snapshot = { bars: ChartBar[]; beforeLast?: ChartBar }
type Cache = Map<string, Snapshot>
const cache = new WeakMap<ChartBar[], Cache>()
const prefixes = new WeakMap<ChartBar[], { cache: Cache; from: number; drop: number }>()

// Only the writer can certify a contiguous prefix. Never link snapshots across corrections.
export function shareChartPrefix(previous: ChartBar[], bars: ChartBar[], drop = 0) {
  const entries = cache.get(previous)
  const from = previous.length - drop - 1
  if (entries && from > 0 && previous !== bars) {
    prefixes.set(bars, { cache: entries, from, drop })
  }
}

function compute(bars: ChartBar[], key: string, tf: Timeframe, tz?: string): Snapshot {
  const prefix = prefixes.get(bars)
  const prior = prefix?.cache.get(key)
  let from = 0
  let skip = 0
  let first: ChartBar | undefined
  const tail: ChartBar[] = []
  if (prefix && prior) {
    from = prefix.from
    if (prefix.drop) {
      const start = bucket(bars[0].timestamp, tf, tz)
      while (skip < prior.bars.length && prior.bars[skip].timestamp < start) {
        skip++
      }
      if (skip === prior.bars.length - 1) {
        from = 0
      } else {
        let end = 1
        while (end < from && bucket(bars[end].timestamp, tf, tz) === start) {
          end++
        }
        first = aggregate(bars.slice(0, end), tf, tz)[0]
      }
    }
    if (from && prior.beforeLast) {
      tail.push({ ...prior.beforeLast })
    }
  }
  for (let i = from; i < bars.length - 1; i++) {
    addToBucket(tail, bars[i], tf, tz)
  }
  const last = bars.at(-1)
  const beforeLast =
    last && tail.at(-1)?.timestamp === bucket(last.timestamp, tf, tz)
      ? { ...tail.at(-1)! }
      : undefined
  if (last) {
    addToBucket(tail, last, tf, tz)
  }
  return {
    bars:
      prior && from
        ? replaceChartTail(prior.bars, prior.bars.length - skip - 1, tail, skip, first)
        : tail,
    beforeLast
  }
}

export function cachedAggregate(bars: ChartBar[], tf: Timeframe, tz?: string): ChartBar[] {
  const key = `${tf}/${tz ?? ''}`
  let entries = cache.get(bars)
  if (!entries) {
    entries = new Map()
    cache.set(bars, entries)
  }
  let result = entries.get(key)
  if (!result) {
    result = compute(bars, key, tf, tz)
    entries.set(key, result)
  }
  return result.bars
}
