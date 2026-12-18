import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
export const pageId = lazyZodSchema(() =>
  z
    .string()
    .max(96)
    .regex(/^(entity|theme|thesis|method|comparison|note)\/[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .refine((id) => !/\/(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id))
)

export const citationId = lazyZodSchema(() => z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/))

export function isReservedLensId(id: string) {
  return id.startsWith('thesis/migrated-')
}
