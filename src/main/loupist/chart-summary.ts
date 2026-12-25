import { isChartReplay } from '../../shared/chart-sample'
import type { ChartState, ChartSummary } from '../../shared/chart'

export function chartSummary(state: ChartState, selectionId = state.selection?.id): ChartSummary {
  const {
    objectRef,
    name,
    symbol,
    mode,
    tf,
    source,
    resolutions,
    cursor,
    feed,
    updatedAt,
    bars,
    headline,
    sessionTimezone
  } = state
  const close = headline?.price ?? bars.at(-1)?.close
  return {
    id: objectRef.id,
    barCount: bars.length,
    hasSelection: !!selectionId,
    selectionId,
    sample: state.sample || isChartReplay(state),
    synthetic: state.synthetic,
    name: name ?? objectRef.id,
    symbol,
    mode: mode ?? 'fixed',
    tf,
    source,
    resolutions: resolutions ?? [state.resolution],
    cursor,
    feed,
    updatedAt: updatedAt ?? feed?.received ?? 0,
    close,
    delta: headline?.changePercent,
    ...(headline?.basis ? { deltaBasis: headline.basis } : {}),
    ...(headline?.session ? { deltaSession: headline.session } : {}),
    ...(headline?.period ? { deltaPeriod: headline.period } : {}),
    ...(headline?.observedMs !== undefined ? { observedMs: headline.observedMs } : {}),
    ...(sessionTimezone ? { sessionTimezone } : {})
  }
}
