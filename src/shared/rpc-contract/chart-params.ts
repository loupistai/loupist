import { z } from 'zod'
import { averageTypes, builtinStudies } from '../chart-compute/model'
import { chartField, chartStyle, scriptCommands } from '../chart-script/schema'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { ChartLayoutSchema, drawingFields, shapes, validDrawingSteps } from './chart-view-params'
import { buildQuoteSchemas } from './chart-quote-params'

export const intervals = ['1m', '5m', '15m', '1H', '4H', '1D', '1W', '1M'] as const
export const studies = ['MA', 'EMA', 'BOLL', 'VOL', 'MACD', 'RSI', 'KDJ'] as const
export { quoteBases, quoteSessions, isValidSessionTimezone } from './chart-quote-params'
export { shapes, validDrawingSteps }
export { ChartLayoutSchema, maxChartStudies } from './chart-view-params'
export { drawingSteps } from './chart-view-params'

export const maxBars = 100_000
export const ChartBarSchema = lazyZodSchema(() =>
  z
    .strictObject({
      timestamp: z.int().nonnegative().max(8640000000000000),
      open: z.number().nullable().optional(),
      high: z.number().nullable().optional(),
      low: z.number().nullable().optional(),
      close: z.number(),
      volume: z.number().nonnegative().nullable().optional()
    })
    .refine(
      ({ open, high, low, close }) =>
        (low == null || low <= Math.min(open ?? close, close)) &&
        (high == null || high >= Math.max(open ?? close, close)),
      'Open and close must fall within the supplied low and high'
    )
)

export const StudyPatchSchema = lazyZodSchema(() => {
  const name = z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\p{Cc}]+$/u)
  return z.strictObject({
    label: z.union([name, z.literal('')]).optional(),
    params: z.record(chartField, z.union([z.string().max(64), z.number(), z.boolean()])).optional(),
    styles: z.record(chartField, chartStyle).optional(),
    replaceStyles: z.boolean().optional(),
    visible: z.boolean().optional(),
    timeframes: z.array(z.enum(intervals)).max(intervals.length).optional()
  })
})

export const ChartParams = lazyZodSchema(() => {
  const stamp = z.int().nonnegative().max(8640000000000000)
  const label = z.string().trim().min(1).max(120)
  const { points, ...appearance } = drawingFields(stamp)
  const interval = z.enum(intervals)
  const layoutRevision = z.int().nonnegative()
  const name = z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\p{Cc}]+$/u)
  const mode = z.enum(['live', 'batch', 'fixed'])
  const { quoteBasis, quoteSession, quoteRef, referenceClose, sessionTimezone } =
    buildQuoteSchemas(stamp)
  const patch = StudyPatchSchema
  const event = z.strictObject({
    eventDate: z.iso.date(),
    publishedAt: z.string().max(40).nullable(),
    text: label
  })
  const frame = z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('tick'),
      atMs: stamp,
      price: z.number(),
      size: z.number().nonnegative().optional(),
      referenceClose: referenceClose.optional(),
      basis: quoteBasis.optional(),
      session: quoteSession.optional()
    }),
    z.strictObject({
      type: z.literal('bar'),
      bar: ChartBarSchema,
      referenceClose: referenceClose.optional(),
      basis: quoteBasis.optional(),
      session: quoteSession.optional()
    }),
    z
      .strictObject({
        type: z.literal('quote'),
        referenceClose: referenceClose.optional(),
        changePercent: z.number().optional(),
        basis: quoteBasis.optional(),
        session: quoteSession.optional(),
        referenceAtMs: stamp.optional()
      })
      .refine(
        (q) => q.referenceClose !== undefined || q.changePercent !== undefined,
        'Specify referenceClose or changePercent'
      ),
    z.strictObject({
      type: z.literal('correct'),
      bar: ChartBarSchema,
      baseRevision: z.int().nonnegative()
    }),
    z.strictObject({ type: z.enum(['heartbeat', 'reconnect']) })
  ])
  return z.strictObject({
    selector: z.string().min(1).max(4096),
    objectId: label,
    expectedScope: z.string().min(1).max(128).optional(),
    command: z.discriminatedUnion('action', [
      ...scriptCommands(ChartBarSchema, patch),
      z.strictObject({
        action: z.literal('open'),
        revision: z.uuid().optional(),
        sessionId: label.optional()
      }),
      z.strictObject({ action: z.literal('list') }),
      z.strictObject({ action: z.literal('rename'), name }),
      z.strictObject({ action: z.literal('mode'), mode }),
      z.strictObject({ action: z.literal('delete'), expectedCursor: z.int().positive() }),
      z.strictObject({
        action: z.literal('read-selection'),
        revision: z.uuid().optional(),
        tf: interval.optional()
      }),
      z.strictObject({
        action: z.literal('select'),
        from: stamp,
        to: stamp,
        revision: z.int(),
        layoutRevision,
        tf: interval
      }),
      z.strictObject({ action: z.literal('timeframe'), tf: interval }),
      z.strictObject({ action: z.literal('layout'), layout: ChartLayoutSchema, layoutRevision }),
      z.strictObject({ action: z.literal('study-catalog') }),
      z.strictObject({ action: z.literal('study-list'), revision: z.uuid().optional() }),
      z.strictObject({
        action: z.literal('study-add'),
        type: z.enum([
          ...builtinStudies,
          'MA',
          'BOLL',
          'SAR',
          'DMI',
          'STOCHRSI',
          'WR',
          'RMA',
          'DONCHIAN',
          'LINREG'
        ]),
        patch: patch.optional(),
        layoutRevision
      }),
      z.strictObject({
        action: z.literal('study-update'),
        averageType: z
          .enum([...averageTypes, 'RMA', 'LINREG'])
          .transform((type) => (type === 'RMA' ? 'SMMA' : type === 'LINREG' ? 'LSMA' : type))
          .optional(),
        id: label,
        patch,
        layoutRevision,
        signal: z
          .strictObject({ key: chartField, automationId: z.uuid(), tf: interval.optional() })
          .nullable()
          .optional()
      }),
      z.strictObject({ action: z.literal('study-remove'), id: label, layoutRevision }),
      z.strictObject({
        action: z.literal('study-move'),
        id: label,
        direction: z.enum(['up', 'down']),
        layoutRevision
      }),
      z.strictObject({
        action: z.literal('study-values'),
        id: label,
        revision: z.uuid().optional(),
        from: stamp.optional(),
        to: stamp.optional(),
        tail: z.int().min(1).max(500).optional()
      }),
      z.strictObject({ action: z.literal('template-list') }),
      z.strictObject({
        action: z.literal('template-save'),
        name,
        layoutRevision
      }),
      z.strictObject({
        action: z.literal('template-delete'),
        name,
        layoutRevision,
        templateVersion: layoutRevision.optional()
      }),
      z.strictObject({
        action: z.literal('template-apply'),
        name,
        layoutRevision,
        templateVersion: layoutRevision.optional()
      }),
      z.strictObject({ action: z.literal('compare'), revision: z.uuid() }),
      z.strictObject({
        action: z.literal('indicator'),
        study: z.enum(studies),
        enabled: z.boolean()
      }),
      z
        .strictObject({
          action: z.literal('draw'),
          kind: z.enum(shapes),
          points,
          text: label.optional(),
          event: event.optional(),
          ...appearance,
          layoutRevision: layoutRevision.optional()
        })
        .refine((d) => validDrawingSteps(d.kind, d.points.length), 'Incorrect anchor count')
        .refine((d) => !d.levels || d.kind === 'fib', 'Only Fibonacci drawings have levels'),
      z.strictObject({
        action: z.literal('draw-update'),
        id: label,
        patch: z
          .strictObject({
            points: points.optional(),
            text: z.string().trim().max(120).optional(),
            ...appearance
          })
          .refine((entry) => Object.values(entry).some((v) => v !== undefined), 'Empty edit'),
        layoutRevision
      }),
      z.strictObject({ action: z.literal('draw-delete'), id: label, layoutRevision }),
      z.strictObject({ action: z.literal('draw-dismiss'), id: label, layoutRevision }),
      z.strictObject({
        action: z.literal('clear'),
        scope: z.literal('all').optional(),
        layoutRevision: layoutRevision.optional()
      }),
      z.strictObject({
        action: z.enum(['undo', 'redo']),
        layoutRevision: layoutRevision.optional()
      }),
      z.strictObject({ action: z.literal('restart-replay') }),
      z.strictObject({
        action: z.literal('load'),
        mode: mode.optional(),
        symbol: name.optional(),
        tf: interval,
        bars: z.array(ChartBarSchema).min(1).max(maxBars),
        source: z.string().trim().min(1).max(512),
        synthetic: z.boolean().optional(),
        expectedCursor: z.int().nonnegative().optional(),
        replace: z.literal(true).optional(),
        events: z.array(event).max(2000).optional(),
        quote: quoteRef.optional(),
        sessionTimezone: sessionTimezone.optional()
      }),
      z.strictObject({
        action: z.literal('stream'),
        recovery: z.boolean().optional(),
        tf: interval.optional(),
        seq: z.int().positive(),
        streamId: label,
        frames: z.array(frame).min(1).max(4096)
      })
    ])
  })
})
export type ChartRequest = z.infer<typeof ChartParams>
export type ChartCommand = ChartRequest['command']
export type ChartLayout = z.infer<typeof ChartLayoutSchema>
export type DrawingPatch = Extract<ChartCommand, { action: 'draw-update' }>['patch']
export type ChartBar = z.infer<typeof ChartBarSchema>
export type Timeframe = (typeof intervals)[number]
export type Study = (typeof studies)[number]
export type Drawing = Omit<Extract<ChartCommand, { action: 'draw' }>, 'layoutRevision'> & {
  author: 'agent' | 'user'
  id: string
}
export type ChartEvent = NonNullable<Extract<ChartCommand, { action: 'load' }>['events']>[number]
