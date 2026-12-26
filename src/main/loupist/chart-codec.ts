import { z } from 'zod'
import { savedStudies } from '../../shared/chart-compute'
import {
  ChartBarSchema,
  ChartLayoutSchema,
  intervals,
  maxBars,
  shapes,
  validDrawingSteps
} from '../../shared/rpc-contract/chart-params'
import { drawingFields } from '../../shared/rpc-contract/chart-view-params'
import { buildQuoteSchemas } from '../../shared/rpc-contract/chart-quote-params'
import { requireThat } from './contract'
import { readJson } from './persisted-json'

function buildSchemas() {
  const count = z.int().nonnegative()
  const timestamp = count.max(8640000000000000)
  const text = z.string().min(1)
  const actor = z.enum(['agent', 'user'])
  const interval = z.enum(intervals)
  const mode = z.enum(['live', 'batch', 'fixed'])
  const optionalNumber = z.number().optional()
  const { quoteBasis, quoteSession, sessionTimezone } = buildQuoteSchemas(timestamp)
  const reference = {
    basis: quoteBasis.optional(),
    session: quoteSession.optional(),
    referenceClose: optionalNumber,
    changePercent: optionalNumber
  }
  const quoteRef = z.object({ ...reference, referenceAtMs: timestamp.optional() })
  const quote = z.object({ ...reference, price: z.number(), observedMs: timestamp })
  const feed = z.object({
    streamId: text,
    seq: count,
    received: timestamp,
    reconnecting: z.boolean(),
    digest: z.string(),
    synthetic: z.boolean().optional(),
    pricedAt: timestamp.optional(),
    recovering: z.boolean().optional(),
    recoverySeq: count.optional(),
    recoveredThrough: count.optional(),
    lastTick: timestamp.optional(),
    quote: quote.optional()
  })
  const event = z.object({ eventDate: z.iso.date(), publishedAt: z.string().nullable(), text })
  const drawing = z
    .object({
      id: text,
      action: z.literal('draw'),
      kind: z.enum(shapes),
      author: actor,
      text: text.optional(),
      event: event.optional(),
      ...drawingFields(timestamp)
    })
    .refine((row) => validDrawingSteps(row.kind, row.points.length))
  const changes = z.object({ drop: text.array(), put: drawing.array() }).array()
  const stack = z.object({ undo: changes, redo: changes })
  const wake = z.object({
    signalId: text,
    at: count,
    outcome: z
      .enum(['recorded', 'unavailable', 'busy', 'limited', 'background', 'unconfirmed'])
      .optional()
  })
  const link = z.object({
    studyId: text,
    versionHash: text,
    key: text,
    automationId: text,
    tf: interval,
    through: count,
    active: z.boolean(),
    generation: count.optional(),
    missed: count.optional(),
    lastMissed: count.optional(),
    restoredThrough: count.optional(),
    unresolvedThrough: count.optional(),
    lastWake: wake.optional(),
    earlierWakes: wake.array().optional(),
    blocked: z.boolean().optional()
  })
  const metadata = {
    name: text.optional(),
    symbol: text.optional(),
    synthetic: z.boolean().optional(),
    sample: z.boolean().optional(),
    source: text,
    tf: interval,
    cursor: count,
    sessionTimezone: sessionTimezone.optional()
  }
  const summary = z.object({
    ...metadata,
    id: text,
    barCount: count,
    hasSelection: z.boolean(),
    selectionId: text.optional(),
    name: text,
    mode,
    resolutions: interval.array(),
    close: optionalNumber,
    delta: optionalNumber,
    deltaBasis: quoteBasis.optional(),
    deltaSession: quoteSession.optional(),
    deltaPeriod: interval.optional(),
    observedMs: timestamp.optional(),
    updatedAt: timestamp,
    feed: feed.optional()
  })
  const tailPatch = z.strictObject({
    last: ChartBarSchema,
    cursor: count,
    revision: count,
    feed: feed.optional(),
    updatedAt: timestamp.optional(),
    quoteRef: quoteRef.optional()
  })
  const legacyTail = z.union([
    z.strictObject({ summary: summary.partial() }),
    tailPatch.extend({ summary: summary.partial().optional() })
  ])
  const tail = z.union([z.strictObject({ summary }), tailPatch.extend({ summary })])
  const chartBars = ChartBarSchema.array()
    .max(maxBars)
    .refine((rows) => rows.every((bar, i) => i === 0 || bar.timestamp > rows[i - 1].timestamp))
  const series = z.object({
    source: text,
    synthetic: z.boolean().optional(),
    events: event.array(),
    bars: chartBars
  })
  const versions = { cursor: count, revision: count, layoutRevision: count }
  const deletedChart = z.strictObject({ ...versions, deleted: z.literal(true) })
  const studies = z.unknown().transform(savedStudies)
  const template = z.object({
    name: text.max(64),
    author: actor,
    studies,
    layout: ChartLayoutSchema.optional()
  })
  const view = z.object({
    ...series.shape,
    ...metadata,
    ...versions,
    objectRef: z.object({ id: text, kind: z.literal('chart') }),
    resolution: interval,
    mode: mode.optional(),
    resolutions: interval.array().optional(),
    feedResolution: interval.optional(),
    fixedSnapshot: z.boolean().optional(),
    updatedAt: timestamp.optional(),
    previousClose: optionalNumber,
    quoteRef: quoteRef.optional(),
    layout: ChartLayoutSchema.optional(),
    drawings: drawing.array(),
    studies,
    headline: quote
      .extend({
        delta: optionalNumber,
        derived: z.boolean().optional(),
        period: interval.optional()
      })
      .optional(),
    coverage: z.object({ candles: z.boolean(), volume: z.boolean() }).optional(),
    studyValues: z.record(text, z.record(text, z.number()).array()).optional(),
    studyErrors: z
      .record(text, z.object({ code: text, message: z.string(), line: z.int(), col: z.int() }))
      .optional()
  })
  const citation = view.extend({
    id: text,
    bars: chartBars.min(1),
    from: timestamp,
    to: timestamp,
    selectedBy: actor.optional(),
    historyStart: timestamp.optional()
  })
  const savedChart = view.extend({
    deleted: z.never().optional(),
    acceptFirstFeed: z.boolean().optional(),
    feed: feed.optional(),
    series: z.partialRecord(interval, series).optional(),
    histories: z
      .partialRecord(
        interval,
        z.object({ id: z.uuid(), start: count, count: count.positive().max(maxBars) })
      )
      .optional(),
    drawingHistory: z
      .object({ user: stack, agent: stack, order: text.array(), dismissed: text.array() })
      .optional(),
    signalLinks: link.array().optional(),
    selectionId: text.optional()
  })
  const record = z.union([deletedChart, savedChart])

  return {
    record,
    tail,
    tailPatch,
    chartBars,
    savedChart,
    deletedChart,
    template,
    citation,
    legacyTail
  }
}

let schemas: ReturnType<typeof buildSchemas> | undefined
export function chartSchemas() {
  return (schemas ??= buildSchemas())
}

export type TailPatch = z.infer<ReturnType<typeof chartSchemas>['tailPatch']>

export function readTail(data: string, id: string) {
  const value = readJson(chartSchemas().tail, data, 'Invalid chart summary')
  requireThat(
    value.summary.id === id &&
      (!('last' in value) ||
        value.summary.observedMs === undefined ||
        value.summary.cursor === value.cursor),
    'Invalid chart summary'
  )
  return value
}

export function readCitation(data: unknown, id: string, revision: string) {
  const snapshot = readJson(chartSchemas().citation, data, 'Invalid chart citation')
  requireThat(snapshot.id === revision && snapshot.objectRef.id === id, 'Invalid chart citation')
  return snapshot
}

export function readChartRecord(data: string, id: string) {
  const row = readJson(chartSchemas().record, data, 'Invalid chart')
  requireThat(row.deleted || row.objectRef.id === id, 'Invalid chart')
  return row
}
