import { cachedAggregate, shareChartPrefix } from './chart-aggregate'
import { replaceChartTail } from './chart-buffer'
import { sampleMinutes, sampleSource } from './chart-sample'
import { aggregationTimezone, bucket, isIntraday, supports } from './chart-time'
import {
  intervals,
  type ChartBar,
  type ChartEvent,
  type Timeframe
} from './rpc-contract/chart-params'

export * from './chart-time'

export type ChartSeriesSlice = {
  bars: ChartBar[]
  source: string
  events: ChartEvent[]
  synthetic?: boolean
}

export type SeriesCollection = ChartSeriesSlice & {
  resolution: Timeframe
  series?: Partial<Record<Timeframe, ChartSeriesSlice>>
  sample?: boolean
  sessionTimezone?: string
}

export type ResolvedChartSeries = {
  bars: ChartBar[]
  resolution: Timeframe
  resolutions: Timeframe[]
  source: string
  events: ChartEvent[]
  synthetic?: boolean
  stitched: boolean
  stitchedFrom?: Timeframe
}

export function supportsTimeframe(
  stored: Pick<SeriesCollection, 'resolution' | 'series' | 'source'>,
  tf: Timeframe
): boolean {
  return (
    supports(stored.resolution, tf) ||
    intervals.some((r) => Boolean(stored.series?.[r]) && supports(r, tf)) ||
    stored.source === sampleSource
  )
}

export function mergeChartEvents(
  stored: Pick<SeriesCollection, 'events' | 'series'>
): ChartEvent[] {
  const lists: ChartEvent[][] = [stored.events]
  if (stored.series) {
    for (const r of intervals) {
      const entry = stored.series[r]
      if (entry?.events.length) {
        lists.push(entry.events)
      }
    }
  }
  if (lists.length === 1) {
    return stored.events
  }
  const seen = new Set<string>()
  const merged: ChartEvent[] = []
  for (const list of lists) {
    for (const event of list) {
      const key = `${event.eventDate}\0${event.publishedAt ?? ''}\0${event.text}`
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(event)
      }
    }
  }
  merged.sort((a, b) => a.eventDate.localeCompare(b.eventDate))
  return merged
}

function firstBucketMatch(bars: ChartBar[], target: number): number {
  let lo = 0
  let hi = bars.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (bars[mid].timestamp < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

function mergeSameBucket(baseLast: ChartBar, tail: ChartBar): ChartBar {
  const merged: ChartBar = {
    timestamp: baseLast.timestamp,
    ...(baseLast.open != null ? { open: baseLast.open } : {}),
    close: tail.close,
    volume:
      baseLast.volume != null && tail.volume != null
        ? Math.max(baseLast.volume, tail.volume)
        : (baseLast.volume ?? tail.volume ?? null)
  }
  if (baseLast.high != null && tail.high != null) {
    merged.high = Math.max(baseLast.high, tail.high)
  }
  if (baseLast.low != null && tail.low != null) {
    merged.low = Math.min(baseLast.low, tail.low)
  }
  return merged
}

export function stitchBaseBars(
  baseBars: ChartBar[],
  baseResolution: Timeframe,
  finerBars: ChartBar[],
  finerResolution: Timeframe,
  sessionTimezone?: string
): { bars: ChartBar[]; stitched: boolean } {
  if (!finerBars.length) {
    return { bars: baseBars, stitched: false }
  }
  const finerTz = aggregationTimezone(finerResolution, sessionTimezone)
  if (!baseBars.length) {
    return { bars: cachedAggregate(finerBars, baseResolution, finerTz), stitched: true }
  }
  const baseLast = baseBars.at(-1)!
  if (bucket(finerBars.at(-1)!.timestamp, baseResolution, finerTz) < baseLast.timestamp) {
    return { bars: baseBars, stitched: false }
  }
  const aggregated = cachedAggregate(finerBars, baseResolution, finerTz)
  const start = firstBucketMatch(aggregated, baseLast.timestamp)
  const tail = aggregated.slice(start)
  const overlap = tail[0].timestamp === baseLast.timestamp
  if (overlap) {
    tail[0] = mergeSameBucket(baseLast, tail[0])
  }
  const bars = replaceChartTail(baseBars, baseBars.length - Number(overlap), tail)
  return { bars, stitched: true }
}

type SeriesRank = { bucketTs: number; observedMs: number; index: number }

function isBetterSeries(a: SeriesRank, b: SeriesRank): boolean {
  return a.bucketTs !== b.bucketTs
    ? a.bucketTs > b.bucketTs
    : a.observedMs !== b.observedMs
      ? a.observedMs > b.observedMs
      : a.index < b.index
}

export function pickFreshestIntradayBars(stored: SeriesCollection): ChartBar[] | undefined {
  let best: (SeriesRank & { bars: ChartBar[] }) | undefined
  for (const r of intervals) {
    if (!isIntraday(r)) {
      break
    }
    const bars = r === stored.resolution ? stored.bars : stored.series?.[r]?.bars
    const last = bars?.at(-1)
    if (!bars?.length || !last) {
      continue
    }
    const rank: SeriesRank = {
      bucketTs: bucket(last.timestamp, '1D', aggregationTimezone(r, stored.sessionTimezone)),
      observedMs: last.timestamp,
      index: intervals.indexOf(r)
    }
    if (!best || isBetterSeries(rank, best)) {
      best = { ...rank, bars }
    }
  }
  return best?.bars
}

function pickFinerSeries(
  stored: SeriesCollection,
  baseResolution: Timeframe,
  baseBars: ChartBar[],
  tf: Timeframe
): { resolution: Timeframe; slice: ChartSeriesSlice } | undefined {
  const baseIdx = intervals.indexOf(baseResolution)
  const baseLastTs = baseBars.at(-1)?.timestamp
  let best: (SeriesRank & { resolution: Timeframe; slice: ChartSeriesSlice }) | undefined
  for (const r of intervals) {
    const index = intervals.indexOf(r)
    if (index >= baseIdx || !supports(r, tf)) {
      continue
    }
    const slice = r === stored.resolution ? stored : stored.series?.[r]
    const last = slice?.bars.at(-1)
    if (!slice?.bars.length || !last) {
      continue
    }
    const bucketTs = bucket(
      last.timestamp,
      baseResolution,
      aggregationTimezone(r, stored.sessionTimezone)
    )
    if (baseLastTs !== undefined && bucketTs < baseLastTs) {
      continue
    }
    const rank: SeriesRank = { bucketTs, observedMs: last.timestamp, index }
    if (!best || isBetterSeries(rank, best)) {
      best = { ...rank, resolution: r, slice }
    }
  }
  return best && { resolution: best.resolution, slice: best.slice }
}

export function chartContributors(stored: SeriesCollection, tf: Timeframe) {
  const resolutions = intervals.filter((r) => stored.resolution === r || stored.series?.[r])
  const baseResolution = resolutions.findLast((r) => supports(r, tf)) ?? stored.resolution
  const selected =
    baseResolution === stored.resolution ? stored : (stored.series?.[baseResolution] ?? stored)
  const finer = pickFinerSeries(stored, baseResolution, selected.bars, tf)
  return { resolutions, baseResolution, selected, finer }
}

export function resolveChartSeries(stored: SeriesCollection, tf: Timeframe): ResolvedChartSeries {
  const { resolutions, baseResolution, selected, finer } = chartContributors(stored, tf)
  const events = mergeChartEvents(stored)
  if (!supports(baseResolution, tf)) {
    const fallback = selected.source === sampleSource ? cachedAggregate(sampleMinutes(), tf) : []
    return {
      bars: fallback,
      resolution: baseResolution,
      resolutions,
      source: selected.source,
      events,
      synthetic: selected.synthetic,
      stitched: false
    }
  }
  const stitchedResult = finer
    ? stitchBaseBars(
        selected.bars,
        baseResolution,
        finer.slice.bars,
        finer.resolution,
        stored.sessionTimezone
      )
    : { bars: selected.bars, stitched: false }
  const tz = aggregationTimezone(baseResolution, stored.sessionTimezone)
  if (tf !== baseResolution && stitchedResult.stitched && selected.bars.length > 1) {
    cachedAggregate(selected.bars, tf, tz)
    shareChartPrefix(selected.bars, stitchedResult.bars)
  }
  const bars =
    tf === baseResolution ? stitchedResult.bars : cachedAggregate(stitchedResult.bars, tf, tz)
  return {
    bars,
    resolution: baseResolution,
    resolutions,
    source: selected.source,
    events,
    synthetic:
      selected.synthetic || (stitchedResult.stitched && finer?.slice.synthetic) || undefined,
    stitched: stitchedResult.stitched,
    stitchedFrom: stitchedResult.stitched ? finer?.resolution : undefined
  }
}
