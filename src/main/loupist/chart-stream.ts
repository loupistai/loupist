import {
  chartCoverage,
  type ChartBarPatch,
  type ChartState,
  type ChartTail
} from '../../shared/chart'
import {
  aggregationTimezone,
  bucket,
  chartContributors,
  resolveChartSeries,
  supportsTimeframe
} from '../../shared/chart-series-resolve'
import type { ChartBar, ChartCommand, Timeframe } from '../../shared/rpc-contract/chart-params'
import type { StoredChart } from './chart-drawings'

function patchBars(
  state: StoredChart,
  next: StoredChart,
  tf: Timeframe,
  displayed?: ChartBar[]
): ChartBarPatch | undefined {
  const before = chartContributors(state, tf)
  const after = chartContributors(next, tf)
  const evictedOverlay =
    after.finer?.resolution === next.resolution &&
    state.bars[0]?.timestamp !== next.bars[0]?.timestamp &&
    bucket(
      next.bars[0].timestamp,
      after.baseResolution,
      aggregationTimezone(next.resolution, next.sessionTimezone)
    ) >= (after.selected.bars.at(-1)?.timestamp ?? 0)
  // Switching the winner or advancing under a finer overlay can rewrite interior buckets.
  if (
    before.baseResolution !== after.baseResolution ||
    before.finer?.resolution !== after.finer?.resolution ||
    (after.finer && after.baseResolution === next.resolution) ||
    evictedOverlay
  ) {
    return
  }
  const previous = resolveChartSeries(state, tf).bars
  const bars = displayed ?? resolveChartSeries(next, tf).bars
  const coverage = chartCoverage(bars, previous)
  if (state.revision === next.revision || previous === bars) {
    return { coverage, drop: 0, from: previous.length, bars: [] }
  }
  let drop = 0
  while (drop < previous.length && previous[drop].timestamp < bars[0].timestamp) {
    drop++
  }
  if (previous.length - drop > bars.length) {
    return
  }
  const from = Math.max(0, previous.length - drop - 1)
  const first =
    from &&
    (drop ||
      (tf !== after.baseResolution && JSON.stringify(bars[0]) !== JSON.stringify(previous[0])))
      ? bars[0]
      : undefined
  return { coverage, drop, first, from, bars: bars.slice(from) }
}

export function streamPayload(
  state: StoredChart,
  next: StoredChart,
  result: ChartState,
  c: Extract<ChartCommand, { action: 'stream' }>,
  panes: Iterable<Timeframe>
): { coverage: ChartBarPatch['coverage']; tail?: ChartTail } {
  const { revision, tf, feed, bars, quoteRef, headline } = result
  const patch =
    state.resolution === next.resolution &&
    state.cursor !== next.cursor &&
    !c.frames.some((f) => f.type === 'correct') &&
    patchBars(state, next, tf, bars)
  if (!patch) {
    return { coverage: chartCoverage(bars) }
  }
  const tail: ChartTail = {
    ...patch,
    signalLinks: state.signalLinks === next.signalLinks ? undefined : next.signalLinks,
    baseCursor: state.cursor,
    baseRevision: state.revision,
    revision,
    tf,
    feed,
    quoteRef,
    headline
  }
  if (revision !== state.revision) {
    for (const sibling of panes) {
      if (sibling === tf || !supportsTimeframe(next, sibling)) {
        continue
      }
      const update = patchBars(state, next, sibling)
      if (update) {
        tail.siblings ??= {}
        tail.siblings[sibling] = update
      }
    }
  }
  return { coverage: patch.coverage, tail }
}
