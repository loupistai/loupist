import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { worldFact, exactPassage, passageIssue } from '../../../shared/loupist/world-fields'

export const editSchema = lazyZodSchema(() => {
  const requestId = z.uuidv4()
  const revisionId = z.string().regex(/^[a-f0-9]{64}$/)
  return z.discriminatedUnion('op', [
    z
      .strictObject({
        op: z.literal('save'),
        requestId,
        previousRevisionId: revisionId.optional(),
        reviewed: z.literal(true),
        available: z.boolean(),
        ...worldFact.shape
      })
      .refine(exactPassage, passageIssue),
    z.strictObject({ op: z.literal('remove'), requestId, revisionId })
  ])
})
