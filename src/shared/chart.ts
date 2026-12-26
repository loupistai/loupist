import type { ChartCoverage } from './chart-coverage'
export type { ChartCoverage }
import type { ChartSignalLink } from './chart-signal'
export type { ChartSignalLink } from './chart-signal'
import type { ChartPlacement } from './chart-placement'
import type { ScriptResult, ScriptDiagnostic } from './chart-script/contracts'
import type { StudyInstance, PlotRow } from './chart-compute/model'
import type { ObjectRef } from './desktop-assets'
import {
  bucket,
  aggregate,
  supports,
  isIntraday,
  normalizeSessionTimezone
} from './chart-series-resolve'
import {
  priceChangePercent,
  type QuoteBasis,
  type QuoteSession,
  type ChartQuoteRef,
  type HeadlineQuote
} from './chart-headline'
import type {
  ChartBar,
  ChartEvent,
  ChartLayout,
  Drawing,
  Timeframe
} from './rpc-contract/chart-params'
import type { Program } from './rpc-contract/program-params'

export type { QuoteBasis, QuoteSession, ChartQuoteRef, HeadlineQuote }
export { bucket, aggregate, supports, isIntraday, normalizeSessionTimezone, priceChangePercent }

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
  deltaBasis?: QuoteBasis
  deltaSession?: QuoteSession
  deltaPeriod?: Timeframe
  observedMs?: number
  sessionTimezone?: string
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
  quote?: {
    price: number
    changePercent?: number
    observedMs: number
    basis?: QuoteBasis
    session?: QuoteSession
    referenceClose?: number
  }
  digest: string
}
export type ChartView = {
  synthetic?: boolean
  name?: string
  symbol?: string
  mode?: ChartMode
  fixedSnapshot?: boolean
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
  quoteRef?: ChartQuoteRef
  sessionTimezone?: string
  headline?: HeadlineQuote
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
export type ChartBarPatch = {
  coverage: ChartCoverage
  drop: number
  first?: ChartBar
  from: number
  bars: ChartBar[]
}
export type ChartTail = ChartBarPatch & {
  coalesced?: boolean
  signalLinks?: ChartSignalLink[]
  baseCursor: number
  baseRevision: number
  revision: number
  tf: Timeframe
  feed?: Feed
  quoteRef?: ChartQuoteRef
  headline?: HeadlineQuote
  siblings?: Partial<Record<Timeframe, ChartBarPatch>>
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
  | 'headline'
  | 'sessionTimezone'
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

export { chartCoverage } from './chart-coverage'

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
