import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const BotResearchWorkspace = lazyZodSchema(() =>
  z.object({
    id: z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[^\p{Cc}]+$/u),
    instance: z.string().min(1).max(256).optional()
  })
)
