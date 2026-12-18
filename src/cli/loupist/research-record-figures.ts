import { createHash } from 'node:crypto'
import { z } from 'zod'
import { worldSourceUrl } from '../../shared/loupist/public-source-url'
import { KnowledgeParams } from '../../shared/rpc-contract/loupist-params'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { RuntimeClientError } from '../runtime/connection/types'
import {
  canonicalDecimal,
  resolveScalePower,
  resolveUnitKind,
  type TokenUnit,
  type UnitKind
} from './research-record-figures-tables'
import {
  extractNumericTokens,
  headerCurrencies,
  headerScales,
  matchCurrencyAtEnd,
  matchCurrencyAtStart,
  matchScaleAtStart,
  matchUnitAtStart,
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
  const before = stripTrailingSign(quote.slice(0, token.start))
  let after = quote.slice(token.end)
  const currencyChecks: (readonly string[])[] = []
  let tokenScale: number | undefined
  let tokenUnit: TokenUnit | undefined

  const prefixCurrency = matchCurrencyAtEnd(before)
  if (prefixCurrency) {
    currencyChecks.push(prefixCurrency.codes)
    const beforeCurrency = before.slice(0, before.length - prefixCurrency.length)
    if (/(?:주당|一株当たり|每股|per share\s+|\/sh\s+|\/share\s+)$/i.test(beforeCurrency)) {
      tokenUnit = 'per_share'
    }
  } else if (/(?:주당|一株当たり|每股|per share\s+|\/sh\s+|\/share\s+)$/i.test(before)) {
    tokenUnit = 'per_share'
  }

  for (let i = 0; i < 3; i++) {
    if (!after || /^[.,;:!?)\]]/.test(after.trimStart())) {
      break
    }
    if (tokenScale === undefined) {
      const scale = matchScaleAtStart(after, row.lang)
      if (scale) {
        tokenScale = scale.power
        after = after.slice(scale.length)
        continue
      }
    }
    if (tokenUnit === undefined) {
      const unit = matchUnitAtStart(after)
      if (unit) {
        tokenUnit = unit.unit
        after = after.slice(unit.length)
        continue
      }
    }
    const curr = matchCurrencyAtStart(after)
    if (curr) {
      currencyChecks.push(curr.codes)
      after = after.slice(curr.length)
      continue
    }
    break
  }

  if (tokenScale !== undefined) {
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

  if (tokenUnit !== undefined) {
    if (tokenUnit === 'percent' && row.expectedUnitKind !== 'percent') {
      return false
    }
    if (tokenUnit === 'shares' && row.expectedUnitKind !== 'shares') {
      return false
    }
    if (tokenUnit === 'per_share' && row.expectedUnitKind !== 'per_share') {
      return false
    }
    if (
      tokenUnit === 'bps' &&
      !(row.expectedUnitKind === 'custom' && /^bps?$/i.test(row.expectedUnit.trim()))
    ) {
      return false
    }
    if (tokenUnit === 'multiple' && row.expectedUnitKind !== 'custom') {
      return false
    }
  }

  if (currencyChecks.length > 0) {
    if (!row.expectedCurrency) {
      return false
    }
    if (!currencyChecks.every((codes) => codes.includes(row.expectedCurrency!))) {
      return false
    }
  } else if (row.expectedCurrency) {
    const headers = headerCurrencies(quote)
    if (headers.length > 0 && !headers.some((codes) => codes.includes(row.expectedCurrency!))) {
      return false
    }
  }
  return true
}

export function quoteContainsNumber(quote: string, value: string, lang = 'en'): boolean {
  const expected = parseExpectedValue(value)
  if (!expected) {
    return false
  }
  return extractNumericTokens(normalizeQuoteChars(quote), lang).some(
    (token) =>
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
  const normalizedQuote = normalizeQuoteChars(quote)
  return extractNumericTokens(normalizedQuote, lang).some(
    (token) =>
      token.magnitude === expected.magnitude &&
      (expected.magnitude === '0' || token.negative === expected.negative) &&
      tokenMatchesRow(normalizedQuote, token, {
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
