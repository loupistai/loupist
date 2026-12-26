import { replaceChartTail } from './chart-buffer'
import { barCounts } from './chart-coverage'
import type { BoundChart, ChartView, ChartNotice } from './chart'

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
  const { feed, revision, baseRevision } = tail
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
  const patch = state.tf === tail.tf ? tail : tail.siblings?.[state.tf]
  if (!patch || patch.from < 0 || patch.from + patch.drop > state.bars.length) {
    return
  }
  const { from, drop, bars: incoming, coverage, first } = patch
  const bars = replaceChartTail(state.bars, from, incoming, drop, first)
  barCounts(bars, state.bars)
  const prior = state.delta
  const previous = prior
    ? [{ from: prior.from, baseRevision: prior.baseRevision }, ...prior.previous.slice(0, 31)].map(
        (row) => (row.from > from ? { ...row, from } : row)
      )
    : []
  const delta = first || drop ? undefined : { from, baseRevision, previous }
  const roll = first || drop ? { from, drop, baseRevision, first } : undefined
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
