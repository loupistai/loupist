import {
  CJK_CHAR_RE,
  COMMA_DECIMAL_LANGS,
  SCALES_BY_LANG,
  SCALE_ABBR_ATTACHED,
  SCALE_ABBR_SPACED,
  SORTED_CURRENCY_MARKERS,
  TOKEN_UNIT_PATTERNS,
  canonicalDecimal,
  type TokenUnit
} from './research-record-figures-tables'

export type NumericToken = {
  magnitude: string
  negative: boolean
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

export function matchCurrencyAtEnd(
  text: string
): { codes: readonly string[]; length: number } | undefined {
  const trimmedEnd = text.replace(/ +$/, '')
  const trailingSpaces = text.length - trimmedEnd.length
  const lower = trimmedEnd.toLowerCase()
  for (const [marker, codes] of SORTED_CURRENCY_MARKERS) {
    const markerLower = marker.toLowerCase()
    if (!lower.endsWith(markerLower)) {
      continue
    }
    const startIdx = trimmedEnd.length - marker.length
    if (/^[a-z]/i.test(marker)) {
      const charBefore = startIdx > 0 ? trimmedEnd[startIdx - 1] : ''
      if (/[a-z0-9]/i.test(charBefore)) {
        continue
      }
      if (/^[A-Z]{3,}$/.test(marker) && trailingSpaces === 0) {
        if (trimmedEnd.slice(startIdx) !== marker) {
          continue
        }
      }
    }
    return { codes, length: marker.length + trailingSpaces }
  }
  return undefined
}

function matchCurrencyAtStart(
  text: string
): { codes: readonly string[]; length: number } | undefined {
  const trimmedStart = text.replace(/^ +/, '')
  const leadingSpaces = text.length - trimmedStart.length
  const lower = trimmedStart.toLowerCase()
  for (const [marker, codes] of SORTED_CURRENCY_MARKERS) {
    const markerLower = marker.toLowerCase()
    if (!lower.startsWith(markerLower)) {
      continue
    }
    if (/[a-z]$/i.test(marker)) {
      const charAfter = trimmedStart[marker.length] ?? ''
      if (/[a-z0-9]/i.test(charAfter)) {
        continue
      }
      if (/^[A-Z]{3,}$/.test(marker)) {
        if (trimmedStart.slice(0, marker.length) !== marker) {
          continue
        }
      }
    }
    if (marker === '元' && CJK_CHAR_RE.test(trimmedStart[marker.length] ?? '')) {
      continue
    }
    return { codes, length: leadingSpaces + marker.length }
  }
  return undefined
}

export function scaleEntriesForLang(lang: string): [string, number][] {
  const dict = SCALES_BY_LANG[lang] ?? SCALES_BY_LANG.en
  return Object.entries(dict).sort((a, b) => b[0].length - a[0].length)
}

function matchScaleInDict(
  trimmedStart: string,
  leadingSpaces: number,
  entries: [string, number][]
): { power: number; length: number } | undefined {
  const lower = trimmedStart.toLowerCase()
  for (const [word, power] of entries) {
    if (!lower.startsWith(word)) {
      continue
    }
    if (/^[a-z]/i.test(word) && /[a-z0-9]/i.test(trimmedStart[word.length] ?? '')) {
      continue
    }
    return { power, length: leadingSpaces + word.length }
  }
  return undefined
}

function matchScaleAtStart(
  text: string,
  lang: string
): { power: number; length: number } | undefined {
  const trimmedStart = text.replace(/^ +/, '')
  const leadingSpaces = text.length - trimmedStart.length
  const preferred = matchScaleInDict(trimmedStart, leadingSpaces, scaleEntriesForLang(lang))
  if (preferred) {
    return preferred
  }
  for (const [otherLang, dict] of Object.entries(SCALES_BY_LANG)) {
    if (otherLang === lang) {
      continue
    }
    const entries = Object.entries(dict).sort((a, b) => b[0].length - a[0].length)
    const hit = matchScaleInDict(trimmedStart, leadingSpaces, entries)
    if (hit) {
      return hit
    }
  }
  const lower = trimmedStart.toLowerCase()
  const abbrTable = leadingSpaces === 0 ? SCALE_ABBR_ATTACHED : SCALE_ABBR_SPACED
  for (const [abbr, power] of Object.entries(abbrTable).sort((a, b) => b[0].length - a[0].length)) {
    if (!lower.startsWith(abbr) || /[a-z0-9]/i.test(trimmedStart[abbr.length] ?? '')) {
      continue
    }
    return { power, length: leadingSpaces + abbr.length }
  }
  return undefined
}

function matchUnitAtStart(text: string): { unit: TokenUnit; length: number } | undefined {
  for (const [re, unit] of TOKEN_UNIT_PATTERNS) {
    const match = re.exec(text)
    if (match) {
      return { unit, length: match[0].length }
    }
  }
  return undefined
}

export function stripTrailingSign(before: string): string {
  return before.replace(/(?<![0-9])[\u2212\u2013-] *$/, '')
}

export function scanTokenSuffix(after: string, lang: string) {
  let rest = after
  let scale: number | undefined
  let unit: TokenUnit | undefined
  const currencies: (readonly string[])[] = []

  for (let i = 0; i < 3; i++) {
    if (!rest || /^[.,;:!?)\]]/.test(rest.trimStart())) {
      break
    }
    if (scale === undefined) {
      const matchedScale = matchScaleAtStart(rest, lang)
      if (matchedScale) {
        scale = matchedScale.power
        rest = rest.slice(matchedScale.length)
        continue
      }
    }
    if (unit === undefined) {
      const matchedUnit = matchUnitAtStart(rest)
      if (matchedUnit) {
        unit = matchedUnit.unit
        rest = rest.slice(matchedUnit.length)
        continue
      }
    }
    const matchedCurrency = matchCurrencyAtStart(rest)
    if (matchedCurrency) {
      currencies.push(matchedCurrency.codes)
      rest = rest.slice(matchedCurrency.length)
      continue
    }
    const connector = (scale !== undefined ? /^ +(?:of|in)(?= +)/i : /^ +in(?= +)/i).exec(rest)
    if (connector) {
      const afterConn = rest.slice(connector[0].length)
      const connCurr = matchCurrencyAtStart(afterConn)
      if (connCurr && !/^(?:\d|[.,]\d)/.test(afterConn.slice(connCurr.length))) {
        currencies.push(connCurr.codes)
        rest = afterConn.slice(connCurr.length)
        continue
      }
    }
    break
  }

  return { scale, unit, currencies, rest }
}

function isAccountingParenNegative(before: string, after: string, lang: string): boolean {
  const withoutSign = stripTrailingSign(before)
  const curr = matchCurrencyAtEnd(withoutSign)
  const withoutPrefix = curr ? withoutSign.slice(0, withoutSign.length - curr.length) : withoutSign
  if (!/\( *$/.test(withoutPrefix)) {
    return false
  }
  const tail = scanTokenSuffix(after, lang).rest.trimStart()
  return tail.startsWith(')') || /^[,;][^()]{0,40}\)/.test(tail)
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
    const matched = matchCurrencyAtEnd(before)
    const withoutPrefix = matched ? before.slice(0, before.length - matched.length) : before
    const negative =
      parsed.magnitude !== '0' &&
      (stripTrailingSign(before) !== before ||
        stripTrailingSign(withoutPrefix) !== withoutPrefix ||
        isAccountingParenNegative(before, after, lang))
    tokens.push({ magnitude: parsed.magnitude, negative, start, end })
  }
  return tokens
}
