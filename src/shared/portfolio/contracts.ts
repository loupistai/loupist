import * as z from 'zod'

function buildContracts() {
  const text = z
    .string()
    .max(2048)
    .refine((s) => s.trim().length > 0)
  const time = z.int().nonnegative()
  const mode = z.enum(['paper', 'live'])
  const decimal = z
    .strictObject({
      value: z
        .string()
        .max(130)
        .regex(/^-?[0-9]+(?:\.[0-9]+)?$/),
      scale: z.int().min(0).max(127)
    })
    .refine(
      ({ value, scale }) =>
        value.replace(/[-.]/g, '').length <= 128 && (value.split('.')[1]?.length ?? 0) === scale
    )
    .readonly()
  const currency = z
    .string()
    .regex(/^[A-Z][A-Z0-9]{2,15}$/)
    .nullable()
  const valuation = z
    .strictObject({
      amount: decimal,
      unit: text,
      currency,
      observedUs: time
    })
    .readonly()
  const quote = z
    .strictObject({
      price: z.number(),
      changePercent: z.number().optional(),
      observedUs: time.optional()
    })
    .readonly()
  return { decimal, valuation, currency, quote, mode }
}

let contracts: ReturnType<typeof buildContracts> | undefined

export function portfolioContracts() {
  return (contracts ??= buildContracts())
}
