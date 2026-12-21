import * as z from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { assetFields, assetText } from './asset-watchlist'

export const assetCommand = lazyZodSchema(() => {
  const grantId = z.uuid()
  const expectedRevision = z.int().nonnegative().optional()
  return z.discriminatedUnion('action', [
    z.strictObject({ action: z.enum(['read', 'close']), grantId }),
    z.strictObject({
      action: z.literal('search'),
      grantId,
      query: z
        .string()
        .max(256)
        .transform((value) => value.replace(/[\t\n\r]/g, ' '))
        .pipe(assetText),
      limit: z.number().optional(),
      kind: z.enum(['ticker', 'isin', 'figi', 'english-name']).optional(),
      market: assetText.optional(),
      currency: assetText.optional(),
      online: z.boolean().optional()
    }),
    z.strictObject({
      action: z.literal('save'),
      grantId,
      entry: assetFields,
      updateId: z.uuid().optional(),
      expectedRevision,
      token: z.uuid().optional()
    }),
    z.strictObject({
      action: z.literal('reuse'),
      grantId,
      id: z.uuid(),
      revision: z.string().regex(/^[a-f0-9]{64}$/)
    }),
    z.strictObject({ action: z.literal('remove'), grantId, expectedRevision, id: z.uuid() })
  ])
})
