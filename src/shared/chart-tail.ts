import { barCounts, chartCoverage } from './chart-coverage'
import {
  aggregate,
  aggregationTimezone,
  bucket,
  firstBucketMatch,
  pickFinerSeries,
  stitchBaseBars,
  supports,
  type SeriesCollection
} from './chart-series-resolve'
import { intervals, type ChartBar, type Timeframe } from './rpc-contract/chart-params'
import type { BoundChart, ChartView, ChartNotice } from './chart'

export function resolveTailBars(
  stored: SeriesCollection,
  tf: Timeframe,
  minChangedTs: number
): ChartBar[] | undefined {
  const resolutions = intervals.filter((r) => stored.resolution === r || stored.series?.[r])
  const baseResolution = resolutions.findLast((r) => supports(r, tf)) ?? stored.resolution
  const selected =
    baseResolution === stored.resolution ? stored : (stored.series?.[baseResolution] ?? stored)
  if (!supports(baseResolution, tf)) {
    return undefined
  }
  if (baseResolution === stored.resolution) {
    const tz = aggregationTimezone(baseResolution, stored.sessionTimezone)
    const start = firstBucketMatch(selected.bars, bucket(minChangedTs, tf, tz), tf, tz, false)
    if (selected.bars.length - start > 2000) {
      return undefined
    }
    return tf === baseResolution
      ? selected.bars.slice(start)
      : aggregate(selected.bars.slice(start), tf, tz)
  }
  const finer = pickFinerSeries(stored, baseResolution, selected.bars, tf)
  if (!finer || finer.resolution !== stored.resolution) {
    return []
  }
  const finerTz = aggregationTimezone(finer.resolution, stored.sessionTimezone)
  const baseLast = selected.bars.at(-1)
  if (!baseLast) {
    const start = firstBucketMatch(
      finer.slice.bars,
      bucket(minChangedTs, tf, finerTz),
      tf,
      finerTz,
      false
    )
    if (finer.slice.bars.length - start > 2000) {
      return undefined
    }
    const baseSlice = aggregate(finer.slice.bars.slice(start), baseResolution, finerTz)
    return tf === baseResolution ? baseSlice : aggregate(baseSlice, tf, finerTz)
  }
  if (bucket(finer.slice.bars.at(-1)!.timestamp, baseResolution, finerTz) < baseLast.timestamp) {
    return []
  }
  if (tf === baseResolution) {
    const stitched = stitchBaseBars(
      [baseLast],
      baseResolution,
      finer.slice.bars,
      finer.resolution,
      stored.sessionTimezone
    )
    return stitched.stitched ? stitched.bars : []
  }
  const baseTz = aggregationTimezone(baseResolution, stored.sessionTimezone)
  const start = firstBucketMatch(
    selected.bars,
    bucket(baseLast.timestamp, tf, baseTz),
    tf,
    baseTz,
    false
  )
  const stitched = stitchBaseBars(
    selected.bars.slice(start),
    baseResolution,
    finer.slice.bars,
    finer.resolution,
    stored.sessionTimezone
  )
  return stitched.stitched ? aggregate(stitched.bars, tf, baseTz) : []
}

export function applyChartTail(
  state: BoundChart,
  { scopeKey, objectRef, cursor, tail, summary }: ChartNotice
): BoundChart | undefined {
  if (
    !tail ||
    scopeKey !== state.scopeKey ||
    objectRef.id !== state.objectRef.id ||
    state.cursor !== tail.baseCursor ||
    state.revision !== tail.baseRevision ||
    (tail.coalesced ? cursor <= state.cursor : cursor !== state.cursor + 1)
  ) {
    return
  }
  const { feed, revision, coverage, from, baseRevision } = tail
  const quoteFields = {
    ...('quoteRef' in tail ? { quoteRef: tail.quoteRef } : {}),
    ...('headline' in tail ? { headline: tail.headline } : {})
  }
  if (tail.signalLinks) {
    state = { ...state, signalLinks: tail.signalLinks }
  }
  if (summary) {
    state = { ...state, mode: summary.mode, updatedAt: summary.updatedAt }
  }
  if (revision === baseRevision) {
    return { ...state, cursor, feed, ...quoteFields }
  }
  if (state.tf !== tail.tf) {
    if (tail.drop || tail.first || !tail.siblings || !(state.tf in tail.siblings)) {
      return
    }
    const incoming = tail.siblings[state.tf]!
    if (!incoming.length) {
      return { ...state, cursor, revision, delta: undefined, roll: undefined, feed, ...quoteFields }
    }
    const firstIncomingTs = incoming[0].timestamp
    let sibFrom: number
    if (!state.bars.length) {
      sibFrom = 0
    } else if (firstIncomingTs > state.bars.at(-1)!.timestamp) {
      sibFrom = state.bars.length
    } else {
      let i = state.bars.length - 1
      while (i >= 0 && state.bars[i].timestamp > firstIncomingTs) {
        i--
      }
      if (i < 0 || state.bars[i].timestamp !== firstIncomingTs) {
        return
      }
      sibFrom = i
    }
    const bars = state.bars.slice(0, sibFrom).concat(incoming)
    const nextCoverage = chartCoverage(
      bars,
      sibFrom >= state.bars.length - 1 ? state.bars : undefined
    )
    const prior = state.delta
    const previous = prior
      ? [{ from: prior.from, baseRevision: prior.baseRevision }, ...prior.previous.slice(0, 31)]
      : []
    return {
      ...state,
      cursor,
      revision,
      bars,
      coverage: nextCoverage,
      delta: { from: sibFrom, baseRevision, previous },
      roll: undefined,
      feed,
      ...quoteFields
    }
  }
  if (tail.from < 0 || tail.from + tail.drop > state.bars.length) {
    return
  }
  const bars = state.bars.slice(tail.drop, tail.drop + from).concat(tail.bars)
  if (tail.first && bars.length) {
    bars[0] = tail.first
  }
  barCounts(bars, state.bars)
  const prior = state.delta
  const previous = prior
    ? [{ from: prior.from, baseRevision: prior.baseRevision }, ...prior.previous.slice(0, 31)]
    : []
  const delta = tail.first || tail.drop ? undefined : { from, baseRevision, previous }
  const roll =
    tail.first || tail.drop ? { from, drop: tail.drop, baseRevision, first: tail.first } : undefined
  return { ...state, cursor, revision, bars, coverage, delta, roll, feed, ...quoteFields }
}

export function chartTailStart(previous: ChartView, next: ChartView) {
  if (!next.delta || previous.objectRef.id !== next.objectRef.id || previous.tf !== next.tf) {
    return
  }
  if (next.delta.baseRevision === previous.revision) {
    return next.delta.from
  }
  return next.delta.previous.find((row) => row.baseRevision === previous.revision)?.from
}
