import { matchCurrencyAtEnd, scanTokenSuffix } from './research-record-figures-suffix'
import { COMMA_DECIMAL_LANGS, canonicalDecimal } from './research-record-figures-tables'

export type NumericToken = {
  magnitude: string
  negative: boolean
  unresolvedSign: boolean
  start: number
  end: number
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const GROUPING_SPACES = new Set(['\u00a0', '\u202f', '\u2009', '\u2007'])

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

export function normalizeQuoteChars(quote: string): string {
  let mapped = ''
  for (const ch of quote) {
    const code = ch.codePointAt(0)!
    if (code >= 0xff01 && code <= 0xff5e) {
      mapped += String.fromCodePoint(code - 0xfee0)
    } else if (code === 0xffe5) {
      mapped += '¥'
    } else if (code === 0xffe6) {
      mapped += '₩'
    } else {
      mapped += ch
    }
  }
  let out = ''
  for (let i = 0; i < mapped.length; i++) {
    const ch = mapped[i]
    if (GROUPING_SPACES.has(ch)) {
      const betweenDigits =
        i > 0 && i + 1 < mapped.length && isAsciiDigit(mapped[i - 1]) && isAsciiDigit(mapped[i + 1])
      out += betweenDigits ? '\u202f' : ' '
    } else if (/\s/u.test(ch)) {
      out += ' '
    } else {
      out += ch
    }
  }
  return out
}

function parseGroupedSpan(
  span: string,
  lang: string
): { negative: boolean; magnitude: string } | undefined {
  if (COMMA_DECIMAL_LANGS.has(lang)) {
    if (/^,\d+$/.test(span)) {
      return canonicalDecimal(`0.${span.slice(1)}`)
    }
    if (/^(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/.test(span)) {
      return canonicalDecimal(span.replaceAll('.', '').replace(',', '.'))
    }
    if (/^\d{1,3}(?:\u202f\d{3})+(?:,\d+)?$/.test(span)) {
      return canonicalDecimal(span.replaceAll('\u202f', '').replace(',', '.'))
    }
    return undefined
  }
  if (/^\.\d+$/.test(span)) {
    return canonicalDecimal(`0${span}`)
  }
  if (/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(span)) {
    return canonicalDecimal(span.replaceAll(',', ''))
  }
  if (/^\d{1,3}(?:\u202f\d{3})+(?:\.\d+)?$/.test(span)) {
    return canonicalDecimal(span.replaceAll('\u202f', ''))
  }
  return undefined
}

export function stripTrailingSign(before: string): string {
  return before.replace(/(?<![0-9])[\u2212\u2013-] *$/, '')
}

type AccountingParenSign = 'none' | 'negative' | 'unresolved'

function stripOpeningTokenPrefix(before: string): string {
  const curr = matchCurrencyAtEnd(before)
  const withoutCurr = curr ? before.slice(0, before.length - curr.length) : before
  return withoutCurr.replace(/(?<![0-9])% *$/, '')
}

function resolveAccountingParenSign(
  before: string,
  after: string,
  lang: string
): AccountingParenSign {
  const withoutPrefix = stripOpeningTokenPrefix(before)
  if (!/\( *$/.test(withoutPrefix)) {
    return 'none'
  }
  const suffix = scanTokenSuffix(after, lang)
  if (!suffix.unresolvedScale && suffix.rest.trimStart().startsWith(')')) {
    return 'negative'
  }
  return 'unresolved'
}

export function extractNumericTokens(normalizedQuote: string, lang: string): NumericToken[] {
  const tokens: NumericToken[] = []
  for (const match of normalizedQuote.matchAll(/(?:[.,]\d+|\d+)(?:[.,\u202f]\d+)*/g)) {
    const span = match[0]
    const start = match.index
    const end = start + span.length
    const before = normalizedQuote.slice(0, start)
    const after = normalizedQuote.slice(end)
    if (
      /0[xX]$/.test(before) ||
      /\d[eE][+\-\u2212\u2013]?$/.test(before) ||
      /^[eE][+\-\u2212\u2013]?\d/.test(after)
    ) {
      continue
    }
    const charBefore = start > 0 ? normalizedQuote[start - 1] : ''
    if (charBefore === '.' || charBefore === ',') {
      continue
    }
    if (span[0] === '.' || span[0] === ',') {
      if (/[a-zA-Z0-9]/.test(charBefore)) {
        continue
      }
    } else if (/[a-zA-Z]/.test(charBefore) && !matchCurrencyAtEnd(before)) {
      continue
    }
    const parsed = parseGroupedSpan(span, lang)
    if (!parsed) {
      continue
    }
    const withoutPrefix = stripOpeningTokenPrefix(before)
    const hasExplicitMinus =
      stripTrailingSign(before) !== before || stripTrailingSign(withoutPrefix) !== withoutPrefix
    const parenSign =
      parsed.magnitude !== '0' && !hasExplicitMinus
        ? resolveAccountingParenSign(before, after, lang)
        : 'none'
    const negative = parsed.magnitude !== '0' && (hasExplicitMinus || parenSign === 'negative')
    const unresolvedSign = parenSign === 'unresolved'
    tokens.push({ magnitude: parsed.magnitude, negative, unresolvedSign, start, end })
  }
  return tokens
}
