import { z } from 'zod'
import { lazyZodSchema } from './schema/lazy-zod-schema'

export const workspaceObjectPlacement = lazyZodSchema(() =>
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.enum(['opened', 'reused']),
      tabId: z.string().min(1).max(512),
      groupId: z.string().min(1).max(512),
      focused: z.boolean()
    }),
    z.strictObject({
      status: z.literal('offer-link'),
      reason: z.enum(['no-safe-target', 'protected-target', 'hidden-in-occupied-group'])
    }),
    z.strictObject({
      status: z.literal('rejected'),
      reason: z.enum(['scope-mismatch', 'invalid-origin'])
    })
  ])
)

export type OpenWorkspaceObjectResult = z.infer<typeof workspaceObjectPlacement>
export type ChartPlacement =
  | OpenWorkspaceObjectResult
  | {
      status: 'unavailable'
      reason: 'no-renderer' | 'no-response'
    }
