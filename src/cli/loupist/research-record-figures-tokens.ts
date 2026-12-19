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
  prefixEnd: number
  end: number
}

export const escapeRegex = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const GROUPING_SPACES = new Set(['\u00a0', '\u202f', '\u2009', '\u2007'])
const LINE_BREAK_CHARS = new Set(['\n', '\r', '\v', '\f', '\u0085', '\u2028', '\u2029'])
const TRAILING_SIGN_RE = /([+±∓\p{Dash}])([ \n]*)$/u
const BLANK_LINE_RE = /\n *\n/
const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'

export function normalizeQuoteChars(quote: string): string {
  const mapped = Array.from(quote, (ch) => {
    const code = ch.codePointAt(0)!
    return code >= 0xff01 && code <= 0xff5e
      ? String.fromCodePoint(code - 0xfee0)
      : ({ 0xffe5: '¥', 0xffe6: '₩' }[code] ?? ch)
  }).join('')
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

const currentCellPrefix = (before: string): string =>
  before.slice(Math.max(before.lastIndexOf('\t'), before.lastIndexOf('|')) + 1)

function markSeparatorLines(quote: string): string {
  // Keep offsets into the original quote while making full divider lines hard cell boundaries.
  return quote.replace(/^[ \t|:=_–—-]+$/gm, (line) =>
    line.replace(/[ \t|:]/g, '').length >= 2 ? '|'.repeat(line.length) : line
  )
}

type Sign = 'none' | 'positive' | 'negative' | 'unresolved'
type SignMarker = NonNullable<ReturnType<typeof readTokenPrefix>['marker']>

function readTokenPrefix(cell: string) {
  const curr = matchCurrencyAtEnd(cell.replace(/\n/g, ' '))
  const withoutCurr = curr ? cell.slice(0, cell.length - curr.length) : cell
  const before = withoutCurr.replace(/(^|\D)% *(?:\n *)?$/, '$1')
  const hasPrefix = before.length < cell.length
  const match = TRAILING_SIGN_RE.exec(before)
  const marker = match && {
    left: before.slice(0, match.index),
    symbol: match[1],
    space: match[2],
    hasPrefix,
    hasCurrencyPrefix: Boolean(curr)
  }
  return { before, hasPrefix, marker }
}

function resolveUnarySign({ left, symbol, space, hasPrefix }: SignMarker): Sign {
  if (symbol === '—' && !space.includes('\n') && /[\p{L}:)] *$/u.test(left)) {
    return 'none'
  }
  if (!/[+−–-]/.test(symbol) || TRAILING_SIGN_RE.test(left) || isDigit(left.at(-1) ?? '')) {
    return 'unresolved'
  }
  if (space.includes('\n')) {
    const line = left.slice(left.lastIndexOf('\n') + 1).trim()
    if (!line || BLANK_LINE_RE.test(space) || (hasPrefix && !line.endsWith('='))) {
      return 'unresolved'
    }
  }
  return symbol === '+' ? 'positive' : 'negative'
}

function resolveAccountingParenSign(before: string, after: string, lang: string) {
  if (!/\([ \n]*$/.test(before)) {
    return 'none'
  }
  const suffix = scanTokenSuffix(after.replace(/\n/g, ' '), lang)
  return !suffix.unresolvedScale && suffix.rest.trimStart().startsWith(')')
    ? 'negative'
    : 'unresolved'
}

type PrevTokenState = {
  end: number
  unprefixedYear: boolean
  atLineStart: boolean
  hasPrefix: boolean
  closedParen: boolean
  openUnresolvedParen: boolean
}

const RATE_CADENCE_RE = /^ *(?:\n *)?(?:[mqy]\/[mqy]|[mqy]-o-[mqy]|[mqy]o[mqy]|p\.a\.)(?![a-z0-9])/i

// Keep currency/% prefixes bound to a trailing minus attached to the next token.
function hasSignedPrefix(gap: string, symbol: string, afterHasCurrency: boolean): boolean {
  if (symbol !== '−' && symbol !== '-') {
    return false
  }
  const beforeSign = gap.replace(/ +$/, '')
  const spaced = beforeSign.length < gap.length
  const curr = matchCurrencyAtEnd(beforeSign)
  if (!curr) {
    return !spaced && /[\n ]%$/.test(beforeSign)
  }
  const splitAt = beforeSign.length - curr.length
  const boundary = beforeSign.slice(0, splitAt)
  const afterBreak = /(?:\n| {2,}) *$/.test(boundary)
  if (SYMBOL_PREFIX_CHARS.has(beforeSign.at(-1) ?? '')) {
    return afterBreak || (boundary.endsWith(' ') && !spaced)
  }
  return (
    !afterHasCurrency &&
    /^[A-Z]{3,4}$/.test(beforeSign.slice(splitAt)) &&
    (afterBreak || (boundary === ' ' && (!spaced || symbol === '−')))
  )
}

function classifySingleDash(
  leftWs: string,
  { symbol: dash, space: rightWs, hasPrefix }: SignMarker,
  prev: PrevTokenState,
  meta: {
    prevHasSuffix: boolean
    suffixCurrOnly: boolean
    afterHasCurrency: boolean
    afterHasQual: boolean
  }
): Sign {
  const dashSign: Sign = prev.openUnresolvedParen ? 'unresolved' : 'positive'
  const leftNl = leftWs.includes('\n')
  const leftBlank = BLANK_LINE_RE.test(leftWs)
  const leftMulti = !leftNl && leftWs.length >= 2
  const rightBlank = BLANK_LINE_RE.test(rightWs)
  const rightEmpty = rightWs === ''
  const bareLabel = prev.atLineStart && !prev.hasPrefix && !meta.prevHasSuffix
  if (dash === '—') {
    return leftNl || rightBlank || (leftMulti && rightEmpty) ? 'unresolved' : dashSign
  }
  if (dash === '−') {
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
    return leftWs === '' ? dashSign : dash === '–' ? 'unresolved' : 'none'
  }
  return leftWs === ' ' &&
    ((prev.unprefixedYear && !meta.prevHasSuffix && (hasPrefix || meta.afterHasQual)) ||
      (meta.suffixCurrOnly && !meta.afterHasCurrency))
    ? 'unresolved'
    : dashSign
}

function classifySignedEndpoint(
  rest: string,
  { symbol, space }: SignMarker,
  prev: PrevTokenState
): Sign {
  if (prev.openUnresolvedParen || BLANK_LINE_RE.test(rest + space)) {
    return 'unresolved'
  }
  if (rest.endsWith('-') && symbol === '-') {
    return /^ +-$/.test(rest) && /^ +$/.test(space) ? 'positive' : 'unresolved'
  }
  if (symbol === '+' || symbol === '−' || symbol === '-') {
    return symbol === '+' ? 'positive' : 'negative'
  }
  return 'unresolved'
}

function matchRange(
  gap: string,
  marker: SignMarker,
  after: string,
  lang: string,
  prev: PrevTokenState
) {
  if (/[\t|]/.test(gap)) {
    return
  }
  const afterSuffix = scanTokenSuffix(after.replace(/\n/g, ' '), lang)
  const afterHasCurrency = Boolean(
    afterSuffix.currencies.length || afterSuffix.reportingCurrencies.length
  )
  if (hasSignedPrefix(gap, marker.symbol, marker.hasCurrencyPrefix || afterHasCurrency)) {
    return
  }
  const suffix = scanTokenSuffix(gap.replace(/\n/g, ' '), lang)
  const rawConsumed = gap.length - suffix.rest.length
  const rawSuffix = gap.slice(0, rawConsumed)
  const suffixCurrOnly =
    rawConsumed > 0 && !suffix.scale && !suffix.unit && suffix.currencies.length > 0
  const drop =
    BLANK_LINE_RE.test(rawSuffix) ||
    (/^ *\n/.test(rawSuffix) && suffixCurrOnly && !afterHasCurrency)
  const consumed = drop ? 0 : rawConsumed
  let rest = gap.slice(consumed)
  rest = prev.closedParen ? rest.replace(/^ *(?:\n *)?\)/, '') : rest
  rest = consumed > 0 && isRateTokenUnit(suffix.unit) ? rest.replace(RATE_CADENCE_RE, '') : rest
  const signStart = prev.end + gap.length
  if (/^ *[-–—][ \n]*$/.test(rest)) {
    return {
      sign: classifySignedEndpoint(rest, marker, prev),
      prefixEnd: signStart - rest.trimStart().length
    }
  }
  if (rest.trim() || !/[−–—-]/.test(marker.symbol)) {
    return
  }
  // An unmarked year or aligned column can precede a signed amount such as USD-$5.
  const currencyPair = !rest && suffixCurrOnly && marker.hasCurrencyPrefix && !afterHasCurrency
  if (currencyPair && marker.symbol === '-' && (prev.unprefixedYear || gap.startsWith('  '))) {
    return { sign: 'unresolved' as const, prefixEnd: signStart }
  }
  const sign = classifySingleDash(rest, marker, prev, {
    prevHasSuffix: gap.length > rest.length,
    suffixCurrOnly,
    afterHasCurrency,
    afterHasQual: afterHasCurrency || Boolean(afterSuffix.scale || afterSuffix.unit)
  })
  return sign === 'none' ? undefined : { sign, prefixEnd: signStart }
}

export function extractNumericTokens(normalizedQuote: string, lang: string): NumericToken[] {
  const tokens: NumericToken[] = []
  const context = markSeparatorLines(normalizedQuote)
  let prev: PrevTokenState | undefined
  for (const match of normalizedQuote.matchAll(/(?:[.,]\d+|\d+)(?:[.,\u202f]\d+)*/g)) {
    const span = match[0]
    const start = match.index
    const end = start + span.length
    const before = context.slice(0, start)
    const after = normalizedQuote.slice(end)
    const charBefore = start > 0 ? normalizedQuote[start - 1] : ''
    const parsed =
      /0[xX]$/.test(before) ||
      /\d[eE][+\-\u2212\u2013]?$/.test(before) ||
      /^[eE][+\-\u2212\u2013]?\d/.test(after) ||
      charBefore === '.' ||
      charBefore === ',' ||
      (span[0] === '.' || span[0] === ','
        ? /[a-zA-Z0-9]/.test(charBefore)
        : /[a-zA-Z]/.test(charBefore) && !matchCurrencyAtEnd(before))
        ? undefined
        : parseGroupedSpan(span, lang)
    if (!parsed) {
      continue
    }
    const cell = currentCellPrefix(before)
    const { before: withoutPrefix, hasPrefix, marker } = readTokenPrefix(cell)
    const signStart = marker ? start - cell.length + marker.left.length : start
    const range =
      prev && marker
        ? matchRange(before.slice(prev.end, signStart), marker, after, lang, prev)
        : undefined
    const sign = range?.sign ?? (marker ? resolveUnarySign(marker) : 'none')
    const parenSign =
      sign === 'none' ? resolveAccountingParenSign(withoutPrefix, after, lang) : 'none'
    const unresolvedSign = sign === 'unresolved' || parenSign === 'unresolved'
    const negative = parsed.magnitude !== '0' && (sign === 'negative' || parenSign === 'negative')
    const prefixEnd = hasPrefix ? start : (range?.prefixEnd ?? signStart)
    prev = {
      end,
      unprefixedYear: !hasPrefix && /^(?:19|20)\d{2}$/.test(parsed.magnitude),
      atLineStart: /(?:^|[\n\t|]) *$/.test(before),
      hasPrefix,
      closedParen: parenSign === 'negative',
      openUnresolvedParen:
        parenSign === 'unresolved' ||
        Boolean(prev?.openUnresolvedParen && range?.sign === 'unresolved')
    }
    tokens.push({ magnitude: parsed.magnitude, negative, unresolvedSign, prefixEnd, end })
  }
  return tokens
}
