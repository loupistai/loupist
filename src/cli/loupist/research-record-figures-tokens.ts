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
const HARD_CELL_BOUNDARY_RE = /[\t|]/
const TRAILING_SIGN_RE = /(?<![0-9])[\u2212\u2013-] *(?:\n *)?$/
const BLANK_LINE_RE = /\n *\n/
const BLANK_LINE_AFTER_SIGN_RE = /(?<![0-9])[\u2212\u2013-] *\n *\n[ \n]*$/
const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'
const hasCurrency = (s: ReturnType<typeof scanTokenSuffix>): boolean =>
  s.currencies.length > 0 || s.reportingCurrencies.length > 0

export function normalizeQuoteChars(quote: string): string {
  let mapped = ''
  for (const ch of quote) {
    const code = ch.codePointAt(0)!
    mapped +=
      code >= 0xff01 && code <= 0xff5e
        ? String.fromCodePoint(code - 0xfee0)
        : code === 0xffe5
          ? '¥'
          : code === 0xffe6
            ? '₩'
            : ch
  }
  let out = ''
  for (let i = 0; i < mapped.length; i++) {
    const ch = mapped[i]
    if (GROUPING_SPACES.has(ch)) {
      const betweenDigits =
        i > 0 && i + 1 < mapped.length && isDigit(mapped[i - 1]) && isDigit(mapped[i + 1])
      out += betweenDigits ? '\u202f' : ' '
    } else if (ch === '\r' && mapped[i + 1] === '\n') {
      out += '\n'
      i++
    } else {
      out += ch === '\t' ? '\t' : LINE_BREAK_CHARS.has(ch) ? '\n' : /\s/u.test(ch) ? ' ' : ch
    }
  }
  return out
}

const DECIMAL_PATTERNS: readonly [RegExp, (s: string) => string][] = [
  [/^,\d+$/, (s) => `0.${s.slice(1)}`],
  [/^(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/, (s) => s.replaceAll('.', '').replace(',', '.')],
  [/^\d{1,3}(?:\u202f\d{3})+(?:,\d+)?$/, (s) => s.replaceAll('\u202f', '').replace(',', '.')]
]
const DOT_PATTERNS: readonly [RegExp, (s: string) => string][] = [
  [/^\.\d+$/, (s) => `0${s}`],
  [/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/, (s) => s.replaceAll(',', '')],
  [/^\d{1,3}(?:\u202f\d{3})+(?:\.\d+)?$/, (s) => s.replaceAll('\u202f', '')]
]

function parseGroupedSpan(span: string, lang: string) {
  const hit = (COMMA_DECIMAL_LANGS.has(lang) ? DECIMAL_PATTERNS : DOT_PATTERNS).find(([re]) =>
    re.test(span)
  )
  return hit ? canonicalDecimal(hit[1](span)) : undefined
}

function currentCellPrefix(before: string): string {
  const cut = Math.max(before.lastIndexOf('\t'), before.lastIndexOf('|'))
  return cut >= 0 ? before.slice(cut + 1) : before
}

export const stripTrailingSign = (before: string): string => before.replace(TRAILING_SIGN_RE, '')

function stripOpeningTokenPrefix(before: string): string {
  const cell = currentCellPrefix(before)
  const curr = matchCurrencyAtEnd(cell.replace(/\n/g, ' '))
  const withoutCurr = curr ? cell.slice(0, cell.length - curr.length) : cell
  return withoutCurr.replace(/(?<![0-9])% *(?:\n *)?$/, '')
}

function resolveAccountingParenSign(
  before: string,
  after: string,
  lang: string
): 'none' | 'negative' | 'unresolved' {
  if (!/\([ \n]*$/.test(stripOpeningTokenPrefix(before))) {
    return 'none'
  }
  const suffix = scanTokenSuffix(after.replace(/\n/g, ' '), lang)
  return !suffix.unresolvedScale && suffix.rest.trimStart().startsWith(')')
    ? 'negative'
    : 'unresolved'
}

type RangeSeparatorSign = 'none' | 'positive' | 'unresolved'
type PrevTokenState = {
  end: number
  magnitude: string
  atLineStart: boolean
  hasPrefix: boolean
  closedParen: boolean
  openUnresolvedParen: boolean
}

const RATE_CADENCE_RE = /^ *(?:\n *)?(?:[mqy]\/[mqy]|[mqy]-o-[mqy]|[mqy]o[mqy]|p\.a\.)(?![a-z0-9])/i

// Keep currency/% prefixes bound to a trailing minus attached to the next token.
function splitTrailingPrefixSign(
  gap: string,
  afterHasCurrency: boolean
): { head: string; tail: string } {
  const signMatch = /([\u2212-]) *(?:\n *)?$/.exec(gap)
  if (!signMatch) {
    return { head: gap, tail: '' }
  }
  const beforeSignRaw = gap.slice(0, signMatch.index)
  const beforeSign = beforeSignRaw.replace(/ +$/, '')
  const spaced = beforeSign.length < beforeSignRaw.length
  const curr = matchCurrencyAtEnd(beforeSign)
  if (curr) {
    const splitAt = beforeSign.length - curr.length
    const boundary = beforeSign.slice(0, splitAt)
    const afterBreak = /(?:\n| {2,}) *$/.test(boundary)
    const isSymbol = SYMBOL_PREFIX_CHARS.has(beforeSign.at(-1) ?? '')
    const splitCurr =
      (afterBreak || boundary.endsWith(' ')) &&
      (isSymbol
        ? !spaced || afterBreak
        : !afterHasCurrency &&
          /^[A-Z]{3,4}$/.test(beforeSign.slice(splitAt)) &&
          (afterBreak || (boundary === ' ' && (!spaced || signMatch[1] === '\u2212'))))
    if (splitCurr) {
      return { head: gap.slice(0, splitAt), tail: gap.slice(splitAt) }
    }
  }
  if (!spaced && /(?:^|[\n ])%$/.test(beforeSign) && /[ \n]$/.test(beforeSign.slice(0, -1))) {
    return { head: gap.slice(0, beforeSign.length - 1), tail: gap.slice(beforeSign.length - 1) }
  }
  return { head: gap, tail: '' }
}

function classifySingleDash(
  [leftWs, dash, rightWs]: [string, string, string],
  prev: PrevTokenState,
  meta: {
    prevHasSuffix: boolean
    currHasPrefix: boolean
    suffixCurrOnly: boolean
    afterHasCurrency: boolean
    afterHasQual: boolean
  }
): RangeSeparatorSign {
  const dashSign: RangeSeparatorSign = prev.openUnresolvedParen ? 'unresolved' : 'positive'
  const leftNl = leftWs.includes('\n')
  const leftBlank = BLANK_LINE_RE.test(leftWs)
  const leftMulti = !leftNl && leftWs.length >= 2
  const rightBlank = BLANK_LINE_RE.test(rightWs)
  const rightEmpty = rightWs === ''
  const bareLabel = prev.atLineStart && !prev.hasPrefix && !meta.prevHasSuffix
  if (dash === '\u2014') {
    return !leftBlank && !rightBlank && (!leftMulti || !rightEmpty) ? dashSign : 'none'
  }
  if (dash === '\u2212') {
    return leftNl || (rightEmpty && leftWs !== '') || (leftMulti && rightWs === ' ' && bareLabel)
      ? 'none'
      : 'unresolved'
  }
  if (rightBlank || leftBlank) {
    return rightBlank ? 'unresolved' : 'none'
  }
  if (leftNl || leftMulti) {
    return (rightEmpty || (bareLabel && rightWs === ' ')) && dash === '-' ? 'none' : 'unresolved'
  }
  if (rightEmpty) {
    return leftWs === '' ? dashSign : dash === '\u2013' ? 'unresolved' : 'none'
  }
  const bareYear = !prev.hasPrefix && !meta.prevHasSuffix && /^(?:19|20)\d{2}$/.test(prev.magnitude)
  const ambiguous =
    leftWs === ' ' &&
    ((bareYear && (meta.currHasPrefix || meta.afterHasQual)) ||
      (meta.suffixCurrOnly && !meta.afterHasCurrency))
  return ambiguous ? 'unresolved' : dashSign
}

function resolveRangeSeparatorSign(
  gap: string,
  after: string,
  lang: string,
  prev: PrevTokenState
): RangeSeparatorSign {
  if (HARD_CELL_BOUNDARY_RE.test(gap)) {
    return 'none'
  }
  const afterSuffix = scanTokenSuffix(after.replace(/\n/g, ' '), lang)
  const afterHasCurrency = hasCurrency(afterSuffix)
  const { head, tail } = splitTrailingPrefixSign(gap, afterHasCurrency)
  if (tail) {
    return 'none'
  }
  const suffix = scanTokenSuffix(head.replace(/\n/g, ' '), lang)
  const rawConsumed = head.length - suffix.rest.length
  const rawSuffix = head.slice(0, rawConsumed)
  const suffixCurrOnly =
    rawConsumed > 0 && !suffix.scale && !suffix.unit && suffix.currencies.length > 0
  const drop =
    BLANK_LINE_RE.test(rawSuffix) ||
    (/^ *\n/.test(rawSuffix) && suffixCurrOnly && !afterHasCurrency)
  const consumed = drop ? 0 : rawConsumed
  let rest = head.slice(consumed)
  rest = prev.closedParen ? rest.replace(/^ *(?:\n *)?\)/, '') : rest
  rest = consumed > 0 && isRateTokenUnit(suffix.unit) ? rest.replace(RATE_CADENCE_RE, '') : rest
  const separator = stripOpeningTokenPrefix(rest)
  if (/^ +-- +$/.test(separator)) {
    return prev.openUnresolvedParen ? 'unresolved' : 'positive'
  }
  if (/^ *(?:--+|\u2013\u2013+) *$/.test(separator)) {
    return 'unresolved'
  }
  const single = /^([ \n]*)([-\u2013\u2014\u2212])([ \n]*)$/.exec(separator)
  return single
    ? classifySingleDash([single[1], single[2], single[3]], prev, {
        prevHasSuffix: head.length - rest.length > 0,
        currHasPrefix: separator.length < rest.length,
        suffixCurrOnly,
        afterHasCurrency,
        afterHasQual: afterHasCurrency || Boolean(afterSuffix.scale || afterSuffix.unit)
      })
    : 'none'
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
    const charBefore = start > 0 ? normalizedQuote[start - 1] : ''
    const badAnchor =
      /0[xX]$/.test(before) ||
      /\d[eE][+\-\u2212\u2013]?$/.test(before) ||
      /^[eE][+\-\u2212\u2013]?\d/.test(after) ||
      charBefore === '.' ||
      charBefore === ',' ||
      (span[0] === '.' || span[0] === ','
        ? /[a-zA-Z0-9]/.test(charBefore)
        : /[a-zA-Z]/.test(charBefore) && !matchCurrencyAtEnd(before))
    const parsed = badAnchor ? undefined : parseGroupedSpan(span, lang)
    if (!parsed) {
      continue
    }
    const nonZero = parsed.magnitude !== '0'
    const cellBefore = currentCellPrefix(before)
    const withoutPrefix = stripOpeningTokenPrefix(cellBefore)
    const rangeSign = prev
      ? resolveRangeSeparatorSign(normalizedQuote.slice(prev.end, start), after, lang, prev)
      : 'none'
    let negative = false
    let unresolvedSign = false
    let closedParen = false
    let openUnresolvedParen = false
    if (rangeSign === 'unresolved') {
      unresolvedSign = nonZero
      openUnresolvedParen = Boolean(prev?.openUnresolvedParen && unresolvedSign)
    } else if (rangeSign === 'none') {
      const boundary =
        before.length > cellBefore.length ? before[before.length - cellBefore.length - 1] : ''
      const cellEndDash = (s: string) =>
        (boundary === '\t' || boundary === '|') && /^ *[-\u2013] *\n *$/.test(s)
      if (
        BLANK_LINE_AFTER_SIGN_RE.test(cellBefore) ||
        BLANK_LINE_AFTER_SIGN_RE.test(withoutPrefix) ||
        cellEndDash(cellBefore) ||
        cellEndDash(withoutPrefix)
      ) {
        unresolvedSign = nonZero
      } else {
        const hasMinus =
          stripTrailingSign(cellBefore) !== cellBefore ||
          stripTrailingSign(withoutPrefix) !== withoutPrefix
        const parenSign = hasMinus ? 'none' : resolveAccountingParenSign(cellBefore, after, lang)
        negative = nonZero && (hasMinus || parenSign === 'negative')
        unresolvedSign = nonZero && parenSign === 'unresolved'
        closedParen = parenSign === 'negative'
        openUnresolvedParen = parenSign === 'unresolved'
      }
    }
    prev = {
      end,
      magnitude: parsed.magnitude,
      atLineStart: /(?:^|[\n\t|]) *$/.test(before),
      hasPrefix: withoutPrefix.length < cellBefore.length,
      closedParen,
      openUnresolvedParen
    }
    tokens.push({ magnitude: parsed.magnitude, negative, unresolvedSign, start, end })
  }
  return tokens
}
