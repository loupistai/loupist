import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
const figureField = lazyZodSchema(() => z.string().trim().min(1).max(256))
export const figureDate = lazyZodSchema(() => z.iso.date())

export const figureInput = lazyZodSchema(() =>
  z.strictObject({
    entity: figureField.optional(),
    symbol: figureField.optional(),
    ticker: figureField.optional(),
    venue: figureField.optional(),
    terms: figureField.optional(),
    quoteCurrency: figureField.optional(),
    lei: figureField.optional(),
    isin: figureField.optional(),
    figi: figureField.optional(),
    figiLevel: figureField.optional(),
    instrument: figureField.optional(),
    network: figureField.optional(),
    contract: figureField.optional(),
    period: figureField.optional(),
    date: figureField.optional(),
    metric: figureField,
    value: z.union([
      figureField,
      z
        .number()
        .finite()
        .transform((n) => String(n))
    ]),
    unit: figureField,
    currency: figureField.optional(),
    scope: figureField,
    basis: figureField,
    lang: figureField.optional(),
    scale: figureField.optional(),
    quote: z.int().positive().optional()
  })
)
