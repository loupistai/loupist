import type { ScriptCommand } from './chart-actions'
import { chartCoverage, bucket, type ChartState, type ChartTemplate } from '../../shared/chart'
import { resolveChartHeadline } from '../../shared/chart-headline'
import { resolveTailBars } from '../../shared/chart-tail'
import {
  aggregationTimezone,
  normalizeSessionTimezone,
  resolveChartSeries,
  supportsTimeframe
} from '../../shared/chart-series-resolve'
import {
  isChartReplay,
  initialChart,
  sampleSource,
  legacySampleSource,
  replayId,
  replaySource
} from '../../shared/chart-sample'
import {
  intervals,
  type ChartCommand,
  type Timeframe
} from '../../shared/rpc-contract/chart-params'
import { captureRange } from './chart-observations'
import { editDrawings, visibleChart, type StoredChart } from './chart-drawings'
import { editStudies, paneLayout, type Actor } from './chart-layout'
import { applyFrames, chartTail, refreshFeedQuote } from './chart-feed'
import { requireThat } from './contract'

export function streamPayload(
  state: StoredChart,
  next: StoredChart,
  result: ChartState,
  c: Extract<ChartCommand, { action: 'stream' }>
) {
  const before = state.resolution === next.resolution ? view(state, result.tf) : undefined
  const feedEvicted =
    state.resolution === next.resolution &&
    state.bars.length > 0 &&
    next.bars.length > 0 &&
    next.bars[0].timestamp > state.bars[0].timestamp
  const baseLastTs =
    result.resolution !== next.resolution
      ? next.series?.[result.resolution]?.bars.at(-1)?.timestamp
      : undefined
  const evicted =
    feedEvicted &&
    result.resolution !== next.resolution &&
    (baseLastTs === undefined ||
      bucket(
        next.bars[0].timestamp,
        result.resolution,
        aggregationTimezone(next.resolution, next.sessionTimezone)
      ) >= baseLastTs)
  const full = evicted || c.frames.some((f) => f.type === 'correct')
  const coverage = chartCoverage(result.bars, full ? undefined : before?.bars)
  const tail = !full && before ? chartTail(before, result, c, coverage) : undefined
  if (tail && !feedEvicted && next.revision !== state.revision && next.bars.length > 0) {
    const minChangedTs = state.bars.length
      ? Math.min(state.bars.at(-1)!.timestamp, next.bars.at(-1)!.timestamp)
      : next.bars[0].timestamp
    const siblings: NonNullable<typeof tail.siblings> = {}
    for (const tf of intervals) {
      if (tf === result.tf || !supportsTimeframe(next, tf)) {
        continue
      }
      const bars = resolveTailBars(next, tf, minChangedTs)
      if (bars !== undefined) {
        siblings[tf] = bars
      }
    }
    if (Object.keys(siblings).length) {
      tail.siblings = siblings
    }
  }
  return { coverage, tail }
}

export function view(stored: StoredChart, tf: Timeframe, author?: Actor): ChartState {
  const resolved = resolveChartSeries(stored, tf)
  return {
    ...visibleChart(stored, author),
    tf,
    bars: resolved.bars,
    resolution: resolved.resolution,
    resolutions: resolved.resolutions,
    source: resolved.source,
    events: resolved.events,
    synthetic: resolved.synthetic,
    feedResolution: stored.resolution,
    mode: stored.mode,
    fixedSnapshot: (stored.mode === 'fixed' && !stored.acceptFirstFeed) || undefined,
    headline: resolveChartHeadline(stored)
  }
}

function selectFeed(state: StoredChart, tf?: Timeframe): StoredChart {
  if (!tf || state.resolution === tf) {
    return state
  }
  const series = { ...state.series }
  const selected = series[tf]
  requireThat(!state.feed && selected, 'Stream resolution changed')
  series[state.resolution] = {
    bars: state.bars,
    source: state.source,
    events: state.events,
    synthetic: state.synthetic
  }
  delete series[tf]
  return { ...state, ...selected, synthetic: selected.synthetic, resolution: tf, series }
}

export function update(
  state: StoredChart,
  c: Exclude<ChartCommand, ScriptCommand | { action: 'delete' }>,
  author: Actor,
  templates: ChartTemplate[]
): StoredChart {
  switch (c.action) {
    case 'rename':
      return { ...state, name: c.name }
    case 'mode':
      return {
        ...state,
        acceptFirstFeed: undefined,
        mode: c.mode,
        feed: c.mode === 'live' ? state.feed : undefined
      }
    case 'load': {
      requireThat(
        ![sampleSource, legacySampleSource, replaySource].includes(c.source),
        'Reserved source'
      )
      requireThat(
        c.expectedCursor === undefined || c.expectedCursor === state.cursor,
        'Chart changed before import'
      )
      requireThat(
        c.bars.every(
          (b, i) =>
            bucket(b.timestamp, c.tf) === b.timestamp &&
            (!i || c.bars[i - 1].timestamp < b.timestamp)
        ),
        'Bars must be aligned and strictly ascending'
      )
      const replace = c.replace === true
      requireThat(!replace || c.expectedCursor !== undefined, 'Chart changed before import')
      const mode = replace ? 'fixed' : (c.mode ?? state.mode)
      const series: NonNullable<StoredChart['series']> = replace ? {} : { ...state.series }
      const keepFeed = state.feed && state.resolution !== c.tf && (!mode || mode === 'live')
      const incoming = {
        bars: c.bars,
        source: c.source,
        events: c.events ?? [],
        synthetic: c.synthetic
      }
      if (keepFeed) {
        series[c.tf] = incoming
      } else {
        if (!replace && !state.sample && state.bars.length && state.resolution !== c.tf) {
          series[state.resolution] = {
            bars: state.bars,
            source: state.source,
            events: state.events,
            synthetic: state.synthetic
          }
        }
        delete series[c.tf]
      }
      const sessionTimezone =
        c.sessionTimezone !== undefined
          ? normalizeSessionTimezone(c.sessionTimezone)
          : replace
            ? undefined
            : state.sessionTimezone
      const quoteRef =
        c.quote !== undefined ? c.quote : replace || c.tf === '1D' ? undefined : state.quoteRef
      const loaded: StoredChart = {
        ...state,
        ...(replace
          ? {
              selection: undefined,
              drawings: [],
              drawingHistory: undefined,
              signalLinks: undefined
            }
          : {}),
        sample: false,
        acceptFirstFeed: !replace && !c.mode ? state.acceptFirstFeed : undefined,
        mode,
        symbol: c.symbol ?? state.symbol,
        sessionTimezone,
        quoteRef,
        series,
        tf: c.tf,
        revision: state.revision + 1,
        ...(keepFeed ? {} : { ...incoming, resolution: c.tf, feed: undefined })
      }
      if (keepFeed && loaded.feed?.quote) {
        loaded.feed = { ...loaded.feed, quote: refreshFeedQuote(loaded, loaded.feed.quote) }
      }
      return loaded
    }
    case 'restart-replay': {
      requireThat(
        isChartReplay(state) && (!state.feed || state.feed.streamId === replayId),
        'Not a sample replay'
      )
      return {
        ...state,
        bars: initialChart(replayId).bars,
        revision: state.revision + 1,
        feed: undefined,
        quoteRef: undefined,
        selection: undefined
      }
    }
    case 'stream':
      requireThat(
        state.acceptFirstFeed || state.mode === 'live',
        'Switch the chart to Live before streaming'
      )
      requireThat(state.source !== sampleSource, 'Load a provider series before streaming')
      return applyFrames(
        selectFeed(
          state.acceptFirstFeed ? { ...state, mode: 'live', acceptFirstFeed: undefined } : state,
          c.tf
        ),
        c,
        Date.now()
      )
    case 'select': {
      requireThat(
        supportsTimeframe(state, c.tf) && state.revision === c.revision,
        'Chart changed. Select the bars again.'
      )
      return { ...state, selection: { ...captureRange(view(state, c.tf), c), selectedBy: author } }
    }
    case 'timeframe':
      requireThat(supportsTimeframe(state, c.tf), 'Unsupported timeframe')
      return state.tf === c.tf ? state : { ...state, tf: c.tf }
    case 'layout':
      return { ...state, layout: paneLayout(c.layout, state.studies) }
    case 'indicator':
    case 'study-add':
    case 'study-update':
    case 'study-remove':
    case 'study-move':
    case 'template-apply': {
      if (c.action === 'study-update' && c.signal?.tf) {
        requireThat(supportsTimeframe(state, c.signal.tf), 'Unsupported timeframe')
      }
      return editStudies(
        state,
        c,
        author,
        templates,
        c.action === 'study-move'
          ? view(state, state.tf)
          : c.action === 'study-update'
            ? view(state, c.signal?.tf ?? state.tf)
            : state
      )
    }
    case 'draw':
    case 'draw-update':
    case 'draw-delete':
    case 'draw-dismiss':
    case 'undo':
    case 'redo':
    case 'clear':
      return editDrawings(state, c, author)
    case 'study-catalog':
    case 'study-list':
    case 'study-values':
    case 'template-save':
    case 'template-delete':
    case 'template-list':
    case 'compare':
    case 'list':
    case 'open':
    case 'read-selection':
      return state
  }
}
