import { z } from 'zod'
import { intervals } from './chart-params'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

const key = lazyZodSchema(() => z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/))
const name = lazyZodSchema(() =>
  z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s))
)
const destination = lazyZodSchema(() =>
  z.union([
    z.strictObject({
      chart: name.refine((id) => id !== '__empty__'),
      streamId: name,
      tf: z.enum(intervals).optional()
    }),
    z.strictObject({ book: key, streamId: key, marksOnly: z.boolean().default(true) })
  ])
)
export type Destination = z.infer<typeof destination>
export const streamDestinations = lazyZodSchema(() =>
  z.record(key, destination).refine((routes) => {
    const ids = Object.values(routes).map((d) =>
      'chart' in d ? `chart:${d.chart}` : `book:${d.book}`
    )
    return ids.length > 0 && ids.length <= 32 && new Set(ids).size === ids.length
  })
)
export const chartMessage = lazyZodSchema(() =>
  z.strictObject({
    target: key,
    seq: z.int().positive(),
    recovery: z.boolean().optional(),
    frames: z.array(z.unknown())
  })
)
export const accountMessage = lazyZodSchema(() =>
  z.strictObject({
    target: key,
    frame: z.object({ book: key, stream: key }).passthrough()
  })
)
