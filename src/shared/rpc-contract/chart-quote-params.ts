import { z } from 'zod'

export const quoteBases = ['prev_close', '24h', 'utc_day', 'prior_day', 'period', 'open'] as const
export const quoteSessions = ['regular', 'pre', 'post', 'closed'] as const
const timezoneValidity = new Map<string, boolean>()

export function isValidSessionTimezone(tz: string): boolean {
  const trimmed = tz.trim()
  if (!trimmed || trimmed.length > 64 || /\p{Cc}/u.test(trimmed)) {
    return false
  }
  const cached = timezoneValidity.get(trimmed)
  if (cached !== undefined) {
    return cached
  }
  let valid = false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    valid = true
  } catch {
    valid = false
  }
  if (timezoneValidity.size < 256) {
    timezoneValidity.set(trimmed, valid)
  }
  return valid
}

export function buildQuoteSchemas(stamp: z.ZodNumber) {
  const quoteBasis = z.enum(quoteBases)
  const quoteSession = z.enum(quoteSessions)
  const referenceClose = z
    .number()
    .refine((n) => Number.isFinite(n) && n !== 0, 'Reference close must be nonzero')
  const quoteRef = z
    .strictObject({
      referenceClose: referenceClose.optional(),
      changePercent: z.number().optional(),
      basis: quoteBasis.optional(),
      session: quoteSession.optional(),
      referenceAtMs: stamp.optional()
    })
    .refine(
      (q) => q.referenceClose !== undefined || q.changePercent !== undefined,
      'Specify referenceClose or changePercent'
    )
  const sessionTimezone = z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine(isValidSessionTimezone, 'Invalid session timezone')
  return { quoteBasis, quoteSession, quoteRef, referenceClose, sessionTimezone }
}
