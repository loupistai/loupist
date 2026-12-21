import type { ScriptCommand } from './chart-actions'
import {
  aggregate,
  bucket,
  supports,
  type ChartState,
  type ChartTemplate
} from '../../shared/chart'
import {
  isChartReplay,
  initialChart,
  sampleSource,
  sampleMinutes,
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
import { applyFrames } from './chart-feed'
import { requireThat } from './contract'

export function view(stored: StoredChart, tf: Timeframe, author?: Actor): ChartState {
  const resolutions = intervals.filter((r) => stored.resolution === r || stored.series?.[r])
  const resolution = resolutions.findLast((r) => supports(r, tf)) ?? stored.resolution
  const selected = stored.series?.[resolution]
  const state: ChartState = {
    ...visibleChart(stored, author),
    ...selected,
    synthetic: selected ? selected.synthetic : stored.synthetic,
    resolution,
    resolutions,
    feedResolution: stored.resolution,
    mode: stored.mode
  }
  if (tf === state.resolution) {
    return { ...state, tf }
  }
  const bars = supports(state.resolution, tf)
    ? state.bars
    : state.source === sampleSource
      ? sampleMinutes()
      : []
  return { ...state, tf, bars: aggregate(bars, tf) }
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
      const replace = author === 'user' && c.expectedCursor !== undefined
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
      return {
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
        series,
        tf: c.tf,
        revision: state.revision + 1,
        ...(keepFeed ? {} : { ...incoming, resolution: c.tf, feed: undefined })
      }
    }
    case 'restart-replay': {
      requireThat(
        author === 'user' &&
          isChartReplay(state) &&
          (!state.feed || state.feed.streamId === replayId),
        'Not a sample replay'
      )
      return {
        ...state,
        bars: initialChart(replayId).bars,
        revision: state.revision + 1,
        feed: undefined,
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
        author === 'user' && state.tf === c.tf && state.revision === c.revision,
        'Chart changed. Select the bars again.'
      )
      return { ...state, selection: captureRange(view(state, c.tf), c) }
    }
    case 'timeframe':
      requireThat(
        supports(state.resolution, c.tf) ||
          intervals.some((r) => state.series?.[r] && supports(r, c.tf)) ||
          state.source === sampleSource,
        'Unsupported timeframe'
      )
      return { ...state, tf: c.tf }
    case 'layout':
      requireThat(author === 'user', 'denied')
      return { ...state, layout: paneLayout(c.layout, state.studies) }
    case 'indicator':
    case 'study-add':
    case 'study-update':
    case 'study-remove':
    case 'study-move':
    case 'template-apply':
      return editStudies(
        state,
        c,
        author,
        templates,
        c.action === 'study-move' || c.action === 'study-update' ? view(state, state.tf) : state
      )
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
