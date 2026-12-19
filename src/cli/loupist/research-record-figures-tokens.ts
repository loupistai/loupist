import { matchCurrencyAtEnd, scanTokenSuffix } from './research-record-figures-suffix'
import {
  COMMA_DECIMAL_LANGS,
  SYMBOL_PREFIX_CHARS,
  canonicalDecimal,
  isRateTokenUnit
} from './research-record-figures-tables'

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
const LINE_BREAK_CHARS = new Set(['\n', '\r', '\v', '\f', '\u0085', '\u2028', '\u2029'])
const CELL_OR_LINE_BOUNDARY_RE = /[\t\n|]| {2,}/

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
    } else if (ch === '\t') {
      out += '\t'
    } else if (LINE_BREAK_CHARS.has(ch)) {
      out += '\n'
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
  const curr = matchCurrencyAtEnd(before.replace(/\n/g, ' '))
  const withoutCurr = curr ? before.slice(0, before.length - curr.length) : before
  return withoutCurr.replace(/(?<![0-9])% *$/, '')
}

function resolveAccountingParenSign(
  before: string,
  after: string,
  lang: string
): AccountingParenSign {
  const withoutPrefix = stripOpeningTokenPrefix(before)
  if (!/\([ \n]*$/.test(withoutPrefix)) {
    return 'none'
  }
  const suffix = scanTokenSuffix(after.replace(/\n/g, ' '), lang)
  if (!suffix.unresolvedScale && suffix.rest.trimStart().startsWith(')')) {
    return 'negative'
  }
  return 'unresolved'
}

type RangeSeparatorSign = 'none' | 'positive' | 'unresolved'
type PrevTokenState = {
  end: number
  closedParen: boolean
  openUnresolvedParen: boolean
}

const RATE_CADENCE_RE = /^ *(?:[mqy]\/[mqy]|[mqy]-o-[mqy]|[mqy]o[mqy]|p\.a\.)(?![a-z0-9])/i

// Keep space-preceded currency/% prefix glued to a minus (e.g. `10M $-5M`, `2025 USD-5`) attached to the next token.
function splitTrailingGluedPrefixSign(
  gap: string,
  after: string,
  lang: string
): { head: string; tail: string } {
  const beforeSign = gap.replace(/[\u2212-] *$/, '')
  if (beforeSign === gap || beforeSign.endsWith(' ')) {
    return { head: gap, tail: '' }
  }
  const curr = matchCurrencyAtEnd(beforeSign)
  if (curr && beforeSign[beforeSign.length - curr.length - 1] === ' ') {
    const splitAt = beforeSign.length - curr.length
    const isSymbolPrefix = SYMBOL_PREFIX_CHARS.has(beforeSign.at(-1) ?? '')
    let isIsoPrefix = false
    if (!isSymbolPrefix && splitAt === 1 && /^[A-Z]{3,4}$/.test(beforeSign.slice(splitAt))) {
      const afterSuffix = scanTokenSuffix(after, lang)
      isIsoPrefix =
        afterSuffix.currencies.length === 0 && afterSuffix.reportingCurrencies.length === 0
    }
    if (isSymbolPrefix || isIsoPrefix) {
      return { head: gap.slice(0, splitAt), tail: gap.slice(splitAt) }
    }
  }
  if (beforeSign.endsWith(' %')) {
    const splitAt = beforeSign.length - 1
    return { head: gap.slice(0, splitAt), tail: gap.slice(splitAt) }
  }
  return { head: gap, tail: '' }
}

function resolveRangeSeparatorSign(
  gap: string,
  after: string,
  lang: string,
  prev: PrevTokenState
): RangeSeparatorSign {
  if (CELL_OR_LINE_BOUNDARY_RE.test(gap)) {
    return 'none'
  }
  const { head, tail } = splitTrailingGluedPrefixSign(gap, after, lang)
  const suffix = scanTokenSuffix(head, lang)
  let rest = suffix.rest
  if (prev.closedParen) {
    rest = rest.replace(/^ *\)/, '')
  }
  if (isRateTokenUnit(suffix.unit)) {
    rest = rest.replace(RATE_CADENCE_RE, '')
  }
  rest += tail
  const separator = stripOpeningTokenPrefix(rest)
  if (/^(?:[-\u2013\u2014] *| +[-\u2013\u2014] +| +-- +)$/.test(separator)) {
    return prev.openUnresolvedParen ? 'unresolved' : 'positive'
  }
  if (/^(?:\u2212 *| +\u2212 +| +\u2013| *(?:--+|\u2013\u2013+) *)$/.test(separator)) {
    return 'unresolved'
  }
  return 'none'
}

export function extractNumericTokens(normalizedQuote: string, lang: string): NumericToken[] {
  const tokens: NumericToken[] = []
  let prev: PrevTokenState | undefined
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
    const rangeSign = prev
      ? resolveRangeSeparatorSign(normalizedQuote.slice(prev.end, start), after, lang, prev)
      : 'none'
    let negative = false
    let unresolvedSign = false
    let closedParen = false
    let openUnresolvedParen = false
    if (rangeSign === 'positive') {
      negative = false
      unresolvedSign = false
    } else if (rangeSign === 'unresolved') {
      unresolvedSign = parsed.magnitude !== '0'
      openUnresolvedParen = Boolean(prev?.openUnresolvedParen && unresolvedSign)
    } else {
      const withoutPrefix = stripOpeningTokenPrefix(before)
      const hasExplicitMinus =
        stripTrailingSign(before) !== before || stripTrailingSign(withoutPrefix) !== withoutPrefix
      const parenSign = !hasExplicitMinus ? resolveAccountingParenSign(before, after, lang) : 'none'
      negative = parsed.magnitude !== '0' && (hasExplicitMinus || parenSign === 'negative')
      unresolvedSign = parsed.magnitude !== '0' && parenSign === 'unresolved'
      closedParen = parenSign === 'negative'
      openUnresolvedParen = parenSign === 'unresolved'
    }
    prev = { end, closedParen, openUnresolvedParen }
    tokens.push({ magnitude: parsed.magnitude, negative, unresolvedSign, start, end })
  }
  return tokens
}
