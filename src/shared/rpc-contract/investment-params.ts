import { isValidWatchField, isWatchTicker } from '../watch-listing'
import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const InvestmentParams = lazyZodSchema(() => {
  const selector = z.string().min(1).max(4096)
  const text = z.string().trim().min(1).max(256).refine(isValidWatchField)
  const write = {
    selector,
    expectedRevision: z.int().nonnegative().optional(),
    requestId: z.uuid()
  }
  return z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('search'),
      query: text,
      lookup: z.enum(['ticker', 'figi', 'isin', 'english-name']).optional(),
      market: text.optional(),
      currency: text.optional(),
      selector: selector.optional()
    }),
    z.strictObject({ action: z.literal('list'), selector }),
    z.strictObject({
      action: z.literal('add'),
      ...write,
      name: text,
      ticker: text.refine(isWatchTicker).optional(),
      lookup: z.literal('ticker').optional(),
      updateId: z.uuid().optional(),
      market: text.optional(),
      currency: text.optional()
    }),
    z.strictObject({ action: z.literal('remove'), ...write, id: z.uuid() })
  ])
})
export type InvestmentRequest = z.infer<typeof InvestmentParams>

export const InvestmentCommandParams = lazyZodSchema(() =>
  z.union([
    InvestmentParams,
    z.strictObject({ action: z.literal('source-list') }),
    z.strictObject({
      action: z.literal('source-set'),
      choice: z.string().regex(/^[a-f0-9]{16}$/),
      remember: z.string().trim().min(1).max(4096).optional()
    }),
    z.strictObject({ action: z.literal('source-clear') })
  ])
)
export type InvestmentSourceRequest = Exclude<
  z.infer<typeof InvestmentCommandParams>,
  InvestmentRequest
>
