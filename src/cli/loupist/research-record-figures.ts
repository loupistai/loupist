import { createHash } from 'node:crypto'
import { z } from 'zod'
import { worldSourceUrl } from '../../shared/loupist/public-source-url'
import { KnowledgeParams } from '../../shared/rpc-contract/loupist-params'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { RuntimeClientError } from '../runtime/connection/types'

const figureField = lazyZodSchema(() => z.string().trim().min(1).max(256))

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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function quoteContainsNumber(quote: string, value: string): boolean {
  const normalizedQuote = quote
    .normalize('NFKC')
    .replaceAll(',', '')
    .replaceAll('\u2212', '-')
    .replaceAll(' ', '')
  const normalizedValue = value
    .normalize('NFKC')
    .replaceAll(',', '')
    .replaceAll('\u2212', '-')
    .trim()
  const negative = normalizedValue.startsWith('-')
  const unsigned = negative ? normalizedValue.slice(1) : normalizedValue
  if (!unsigned) {
    return false
  }
  const trimmed = unsigned.includes('.') ? unsigned.replace(/\.?0+$/, '') : unsigned
  const candidates = trimmed && trimmed !== unsigned ? [unsigned, trimmed] : [unsigned]
  return candidates.some((candidate) => {
    const regex = negative
      ? new RegExp(`[-(\\u2212]${escapeRegex(candidate)}(?![0-9.])`)
      : new RegExp(`(?<![0-9.])${escapeRegex(candidate)}(?![0-9.])`)
    return regex.test(normalizedQuote)
  })
}

function digest(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

function invalid(message: string, details?: object): never {
  throw new RuntimeClientError('invalid_argument', message, { ...details, writes: 0 })
}

export function validateWorldUrlPreflight(url: string | undefined): void {
  if (url === undefined) {
    return
  }
  const parsed = worldSourceUrl.safeParse(url)
  if (!parsed.success) {
    invalid('url: Use a public HTTP or HTTPS URL without credentials, signatures, or 64-hex IDs.', {
      path: 'url',
      reason: 'invalid_world_url'
    })
  }
}

export function prepareFigures(
  selector: string,
  requestId: string,
  figures: z.infer<typeof figureInput>[],
  quotes: string[],
  metadata: { title: string; url?: string; publisher?: string }
) {
  if (!figures.length) {
    return undefined
  }
  const figureRows = figures.map((row, index) => {
    const { quote, ...fields } = row
    if (quote !== undefined) {
      const passage = quotes[quote - 1]
      if (passage === undefined) {
        const path = `figures.${index}.quote`
        invalid(`${path}: Select a quote from 1 to ${quotes.length}.`, {
          path,
          quote,
          reason: 'invalid_quote'
        })
      }
      if (!quoteContainsNumber(passage, fields.value)) {
        const path = `figures.${index}.value`
        invalid(`${path}: Figure value "${fields.value}" does not appear in quote ${quote}.`, {
          path,
          quote,
          reason: 'ungrounded_figure'
        })
      }
    }
    if (fields.scale && !fields.lang && /^(?:billion|trillion)$/i.test(fields.scale.trim())) {
      const path = `figures.${index}.lang`
      invalid(`${path}: Specify lang (e.g. "en") when using scale "${fields.scale}".`, {
        path,
        reason: 'ambiguous_scale_language'
      })
    }
    return fields
  })
  return KnowledgeParams.parse({
    selector,
    requestId: digest('figures', requestId),
    action: 'ingest',
    input: JSON.stringify(figureRows),
    ...(metadata.title && { title: metadata.title }),
    ...(metadata.url && { url: metadata.url }),
    ...(metadata.publisher && { publisher: metadata.publisher })
  })
}
