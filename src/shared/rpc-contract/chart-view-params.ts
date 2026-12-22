import { z } from 'zod'
import { studyColors } from '../chart-compute/model'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const shapes = [
  'level',
  'ray',
  'trend',
  'extended',
  'vertical',
  'channel',
  'fib',
  'ruler',
  'zone',
  'text',
  'buy',
  'sell',
  'earnings',
  'news'
] as const

export function drawingSteps(kind: (typeof shapes)[number]) {
  if (kind === 'channel') {
    return 3
  }
  return ['trend', 'ray', 'extended', 'zone', 'fib', 'ruler'].includes(kind) ? 2 : 1
}

export function validDrawingSteps(kind: (typeof shapes)[number], count: number) {
  // A one-point ray is the original horizontal ray.
  return count === drawingSteps(kind) || (kind === 'ray' && count === 1)
}

export const maxChartStudies = 64

export const ChartLayoutSchema = lazyZodSchema(() => {
  const pane = z.string().min(1).max(128)
  const placement = z.strictObject({
    id: pane,
    height: z.int().min(1).max(4096).optional(),
    collapsed: z.boolean().optional()
  })
  return z.strictObject({
    scale: z.enum(['normal', 'logarithm', 'percentage']).optional(),
    series: z.enum(['candles', 'hollow', 'ohlc', 'area', 'heikin']).optional(),
    panes: z
      .array(placement)
      .max(maxChartStudies + 1)
      .optional(),
    maximized: pane.optional(),
    leftAxis: pane.optional()
  })
})

export const chartColor = lazyZodSchema(() =>
  z.union([z.enum(studyColors), z.string().regex(/^#[a-f0-9]{6}$/i)])
)

export function drawingFields(stamp: z.ZodNumber) {
  const point = z.strictObject({ timestamp: stamp, value: z.number() })
  return {
    points: z.array(point).min(1).max(3),
    color: chartColor.optional(),
    width: z.int().min(1).max(4).optional(),
    dashed: z.boolean().optional(),
    locked: z.boolean().optional(),
    levels: z
      .array(z.number().min(-10).max(10))
      .min(1)
      .max(24)
      .refine((levels) => new Set(levels).size === levels.length, 'Repeated level')
      .optional()
  }
}
