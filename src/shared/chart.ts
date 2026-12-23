import type { ChartCoverage } from './chart-coverage'
export type { ChartCoverage }
import type { ChartSignalLink } from './chart-signal'
export type { ChartSignalLink } from './chart-signal'
import type { ChartPlacement } from './chart-placement'
import type { ScriptResult, ScriptDiagnostic } from './chart-script/contracts'
import type { StudyInstance, PlotRow } from './chart-compute/model'
import type { ObjectRef } from './desktop-assets'
import {
  intervals,
  type ChartBar,
  type ChartEvent,
  type ChartLayout,
  type Drawing,
  type Timeframe
} from './rpc-contract/chart-params'
import type { Program } from './rpc-contract/program-params'

export type ChartMode = 'live' | 'batch' | 'fixed'
export type ChartSummary = {
  barCount: number
  hasSelection: boolean
  selectionId?: string
  sample?: boolean
  synthetic?: boolean
  id: string
  name: string
  symbol?: string
  mode: ChartMode
  source: string
  tf: Timeframe
  resolutions: Timeframe[]
  close?: number
  delta?: number
  updatedAt: number
  cursor: number
  feed?: Feed
  programId?: string
  programStatus?: Program['status']
}
export type Feed = {
  synthetic?: boolean
  streamId: string
  seq: number
  received: number
  reconnecting: boolean
  pricedAt?: number
  recovering?: boolean
  recoverySeq?: number
  recoveredThrough?: number
  lastTick?: number
  quote?: { price: number; changePercent?: number; observedMs: number }
  digest: string
}
export type ChartView = {
  synthetic?: boolean
  name?: string
  symbol?: string
  mode?: ChartMode
  resolutions?: Timeframe[]
  feedResolution?: Timeframe
  updatedAt?: number
  programId?: string
  programStatus?: Program['status']
  sample?: boolean
  objectRef: ObjectRef<'chart'>
  cursor: number
  revision: number
  source: string
  tf: Timeframe
  resolution: Timeframe
  bars: ChartBar[]
  previousClose?: number
  layoutRevision: number
  layout?: ChartLayout
  studies: StudyInstance[]
  studyValues?: Record<string, PlotRow[]>
  studyErrors?: Record<string, ScriptDiagnostic>
  coverage?: ChartCoverage
  roll?: { drop: number; from: number; baseRevision: number; first?: ChartBar }
  delta?: { from: number; baseRevision: number; previous: { from: number; baseRevision: number }[] }
  drawings: Drawing[]
  events: ChartEvent[]
}
export type CitationSnapshot = ChartView & {
  selectedBy?: 'agent' | 'user'
  id: string
  from: number
  to: number
  historyStart?: number
}
export type ChartTemplate = {
  name: string
  author: 'user' | 'agent'
  studies: StudyInstance[]
  layout?: ChartLayout
}
export type ChartState = ChartView & {
  signalLinks?: ChartSignalLink[]
  canUndo?: boolean
  canRedo?: boolean
  feed?: Feed
  selection?: CitationSnapshot
  templates?: ChartTemplate[]
  templateVersion?: number
}
export type ChartTail = {
  coalesced?: boolean
  signalLinks?: ChartSignalLink[]
  baseCursor: number
  baseRevision: number
  revision: number
  tf: Timeframe
  feed?: Feed
  coverage: ChartCoverage
  drop: number
  first?: ChartBar
  from: number
  bars: ChartBar[]
}
export type ChartStream = Pick<
  ChartState,
  | 'mode'
  | 'feedResolution'
  | 'resolutions'
  | 'objectRef'
  | 'cursor'
  | 'revision'
  | 'layoutRevision'
  | 'tf'
  | 'resolution'
  | 'source'
  | 'sample'
  | 'synthetic'
  | 'feed'
> & {
  count: number
  last?: ChartBar
  coverage: ChartCoverage
  studies: string[]
  visibleStudies: string[]
  selectionId?: string
  tail?: ChartTail
}
export type ChartNotice = {
  deleted?: boolean
  summary?: ChartSummary
  workspace: string
  scopeKey: string
  objectRef: ObjectRef<'chart'>
  cursor: number
  tail?: ChartTail
  templateVersion?: number
  reveal?: {
    linked?: { botId: string; selectedAt: number; fingerprint: string }
    reply?: { requestId: string; expiresAt: number }
    sessionId?: string
    revision?: string
  }
}
export type ChartResult = {
  placement?: ChartPlacement
  signals?: { automationId: string; signalId: string }[]
  summaries?: ChartSummary[]
  tombstones?: { id: string; cursor: number }[]
  summary?: ChartSummary
  deleted?: { id: string; cursor: number }
  script?: ScriptResult
  objects: string[]
  state?: ChartState
  current?: ChartState
  stream?: ChartStream
  templateVersion?: number
  templates?: ChartTemplate[]
  comparison?: ChartComparison
  page?: {
    study: StudyInstance
    values: { timestamp: number; plots: PlotRow }[]
    previousTo?: number
  }
}

export function feedStatus(feed: Feed | undefined, now: number) {
  if (!feed) {
    return 'Offline'
  }
  if (feed.reconnecting || feed.recovering) {
    return 'Reconnecting'
  }
  if (!feed.quote) {
    return 'Waiting'
  }
  return now - (feed.pricedAt ?? feed.received) > 30000 ? 'Stale' : 'Live'
}

const step = {
  '1m': 60000,
  '5m': 300000,
  '15m': 900000,
  '1H': 3600000,
  '4H': 14400000,
  '1D': 86400000
}
export function bucket(ms: number, tf: Timeframe) {
  if (tf === '1M') {
    const date = new Date(ms)
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
  }
  if (tf === '1W') {
    return Math.floor((ms + 259200000) / 604800000) * 604800000 - 259200000
  }
  return Math.floor(ms / step[tf]) * step[tf]
}
export function supports(resolution: Timeframe, tf: Timeframe) {
  return (
    intervals.indexOf(tf) >= intervals.indexOf(resolution) && !(resolution === '1W' && tf === '1M')
  )
}

export { chartCoverage } from './chart-coverage'

export function priceChangePercent(close: number, previous?: number | null) {
  if (!previous) {
    return undefined
  }
  const change = ((close - previous) / Math.abs(previous)) * 100
  return Number.isFinite(change) ? change : undefined
}

export function aggregate(bars: ChartBar[], tf: Timeframe): ChartBar[] {
  const result: ChartBar[] = []
  for (const row of bars) {
    const timestamp = bucket(row.timestamp, tf)
    const last = result.at(-1)
    if (!last || last.timestamp !== timestamp) {
      result.push({ ...row, timestamp })
      continue
    }
    if (last.high == null || row.high == null) {
      delete last.high
    } else {
      last.high = Math.max(last.high, row.high)
    }
    if (last.low == null || row.low == null) {
      delete last.low
    } else {
      last.low = Math.min(last.low, row.low)
    }
    last.close = row.close
    last.volume = last.volume == null || row.volume == null ? null : last.volume + row.volume
  }
  return result
}

export function scopeChartCitation(snapshot: CitationSnapshot): CitationSnapshot {
  const { tf, bars, drawings, events } = snapshot
  const dayOrPeriod = tf === '1W' || tf === '1M' ? tf : '1D'
  const selected = new Set(bars.map((bar) => bucket(bar.timestamp, dayOrPeriod)))
  const inSelection = (event: ChartEvent) =>
    selected.has(bucket(Date.parse(event.eventDate), dayOrPeriod))
  return {
    ...snapshot,
    events: events.filter(inSelection),
    drawings: drawings.filter((d) => !d.event || inSelection(d.event))
  }
}

export function compareLatest(snapshot: CitationSnapshot, latest: ChartView) {
  const byTime = new Map(
    latest.bars
      .filter((b) => b.timestamp >= snapshot.from && b.timestamp <= snapshot.to)
      .map((b) => [b.timestamp, b])
  )
  const changes: {
    timestamp: number
    field: 'open' | 'high' | 'low' | 'close' | 'volume' | 'added'
    before?: number | null
    after?: number | null
  }[] = []
  for (const old of snapshot.bars) {
    const next = byTime.get(old.timestamp)
    byTime.delete(old.timestamp)
    for (const field of ['open', 'high', 'low', 'close', 'volume'] as const) {
      if ((old[field] ?? null) !== (next?.[field] ?? null)) {
        changes.push({ timestamp: old.timestamp, field, before: old[field], after: next?.[field] })
      }
    }
  }
  for (const row of byTime.values()) {
    changes.push({ timestamp: row.timestamp, field: 'added', after: row.close })
  }
  return changes
}

export type ChartComparison = {
  bars: ReturnType<typeof compareLatest>
  revision: number
  source: string
  historyStart: number
  edits: string[]
  unavailable?: string[]
  plots: { timestamp: number; id: string; plot: string; before?: number; after?: number }[]
  total: number
}

export type BoundChart = ChartState & { scopeKey: string }

export { applyChartTail, chartTailStart } from './chart-tail'
