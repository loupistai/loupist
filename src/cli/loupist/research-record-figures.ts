import { createHash } from 'node:crypto'
import { z } from 'zod'
import { worldSourceUrl } from '../../shared/loupist/public-source-url'
import { KnowledgeParams } from '../../shared/rpc-contract/loupist-params'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { RuntimeClientError } from '../runtime/connection/types'
import {
  canonicalDecimal,
  isRateTokenUnit,
  resolveScalePower,
  resolveUnitKind,
  type UnitKind
} from './research-record-figures-tables'
import {
  detectPrefixUnit,
  headerScales,
  isExpectedRateUnit,
  matchesUnitAndCurrencyHeaders,
  resolveEffectiveTokenUnit
} from './research-record-figures-headers'
import { matchCurrencyAtEnd, scanTokenSuffix } from './research-record-figures-suffix'
import {
  extractNumericTokens,
  normalizeQuoteChars,
  stripTrailingSign,
  type NumericToken
} from './research-record-figures-tokens'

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

function parseExpectedValue(value: string) {
  return canonicalDecimal(value.normalize('NFKC').replaceAll('\u2212', '-').trim())
}

function tokenMatchesRow(
  quote: string,
  token: NumericToken,
  row: {
    lang: string
    expectedPower: number
    expectedUnitKind: UnitKind
    expectedUnit: string
    expectedCurrency: string | undefined
  }
): boolean {
  if (token.unresolvedSign) {
    return false
  }
  const before = stripTrailingSign(quote.slice(0, token.start))
  const currencyChecks: (readonly string[])[] = []
  let prefixUnit: ReturnType<typeof detectPrefixUnit>

  const prefixCurrency = matchCurrencyAtEnd(before)
  if (prefixCurrency) {
    currencyChecks.push(prefixCurrency.codes)
    prefixUnit = detectPrefixUnit(before.slice(0, before.length - prefixCurrency.length))
  } else {
    prefixUnit = detectPrefixUnit(before)
  }

  const suffix = scanTokenSuffix(quote.slice(token.end), row.lang)
  if (suffix.unresolvedScale) {
    return false
  }
  currencyChecks.push(...suffix.currencies)
  const tokenScale = suffix.scale
  const tokenUnit = suffix.unit ?? prefixUnit?.unit
  const after = suffix.rest

  const inferredUnit = suffix.unit === undefined && Boolean(prefixUnit?.inferred)
  const { effectiveUnit } = resolveEffectiveTokenUnit(after, tokenUnit, inferredUnit)

  if (isRateTokenUnit(effectiveUnit)) {
    if (row.expectedPower !== 0 || tokenScale !== undefined) {
      return false
    }
  } else if (tokenScale !== undefined) {
    if (tokenScale !== row.expectedPower) {
      return false
    }
  } else {
    const scales = headerScales(quote, row.lang)
    if (row.expectedPower > 0) {
      if (scales.length !== 1 || scales[0] !== row.expectedPower) {
        return false
      }
    } else if (scales.length > 0) {
      return false
    }
  }

  return matchesUnitAndCurrencyHeaders(
    quote,
    before,
    after,
    currencyChecks,
    tokenUnit,
    row,
    inferredUnit,
    suffix.reportingCurrencies
  )
}

export function quoteContainsNumber(quote: string, value: string, lang = 'en'): boolean {
  const expected = parseExpectedValue(value)
  if (!expected) {
    return false
  }
  return extractNumericTokens(normalizeQuoteChars(quote), lang).some(
    (token) =>
      !token.unresolvedSign &&
      token.magnitude === expected.magnitude &&
      (expected.magnitude === '0' || token.negative === expected.negative)
  )
}

export function quoteMatchesFigure(
  quote: string,
  row: Pick<z.infer<typeof figureInput>, 'value' | 'unit' | 'currency' | 'lang' | 'scale'>
): boolean {
  const expected = parseExpectedValue(row.value)
  if (!expected) {
    return false
  }
  const lang = row.lang?.trim() || 'en'
  const expectedPower = resolveScalePower(lang, row.scale)
  if (expectedPower === undefined) {
    return false
  }
  const expectedCurrency = row.currency?.trim().toUpperCase()
  const expectedUnitKind = resolveUnitKind(row.unit, expectedCurrency)
  if (expectedPower > 0 && isExpectedRateUnit(expectedUnitKind, row.unit)) {
    return false
  }
  const normalizedQuote = normalizeQuoteChars(quote)
  const flatQuote = normalizedQuote.replace(/[\t\n]/g, ' ')
  return extractNumericTokens(normalizedQuote, lang).some(
    (token) =>
      !token.unresolvedSign &&
      token.magnitude === expected.magnitude &&
      (expected.magnitude === '0' || token.negative === expected.negative) &&
      tokenMatchesRow(flatQuote, token, {
        lang,
        expectedPower,
        expectedUnitKind,
        expectedUnit: row.unit,
        expectedCurrency
      })
  )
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
    if (quote !== undefined && quotes[quote - 1] === undefined) {
      const path = `figures.${index}.quote`
      invalid(`${path}: Select a quote from 1 to ${quotes.length}.`, {
        path,
        quote,
        reason: 'invalid_quote'
      })
    }
    if (fields.scale && !fields.lang && /^(?:billion|trillion)$/i.test(fields.scale.trim())) {
      const path = `figures.${index}.lang`
      invalid(`${path}: Specify lang (e.g. "en") when using scale "${fields.scale}".`, {
        path,
        reason: 'ambiguous_scale_language'
      })
    }
    if (quote !== undefined && !quoteMatchesFigure(quotes[quote - 1], fields)) {
      const path = `figures.${index}.value`
      invalid(
        `${path}: Figure value "${fields.value}" does not match the sign, scale, unit, or currency in quote ${quote}.`,
        {
          path,
          quote,
          reason: 'ungrounded_figure'
        }
      )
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
