import {
  CJK_CHAR_RE,
  COMMA_DECIMAL_LANGS,
  SCALES_BY_LANG,
  SCALE_ABBR_ATTACHED,
  SCALE_ABBR_SPACED,
  SORTED_CURRENCY_MARKERS,
  SYMBOL_PREFIX_CHARS,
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

export function normalizeQuoteChars(quote: string): string {
  let out = ''
  for (const ch of quote) {
    const code = ch.codePointAt(0)!
    if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCodePoint(code - 0xfee0)
    } else if (code === 0xffe5) {
      out += '¥'
    } else if (code === 0xffe6) {
      out += '₩'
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
    if (/^(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/.test(span)) {
      return canonicalDecimal(span.replaceAll('.', '').replace(',', '.'))
    }
    return undefined
  }
  if (/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(span)) {
    return canonicalDecimal(span.replaceAll(',', ''))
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
    if (/^[a-z]+$/i.test(marker)) {
      const charBefore = startIdx > 0 ? trimmedEnd[startIdx - 1] : ''
      if (/[a-z0-9]/i.test(charBefore)) {
        continue
      }
      if (marker === marker.toUpperCase() && marker.length >= 3 && trailingSpaces === 0) {
        if (trimmedEnd.slice(startIdx) !== marker) {
          continue
        }
      }
    }
    return { codes, length: marker.length + trailingSpaces }
  }
  return undefined
}

export function matchCurrencyAtStart(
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
    if (/^[a-z]+$/i.test(marker)) {
      const charAfter = trimmedStart[marker.length] ?? ''
      if (/[a-z0-9]/i.test(charAfter)) {
        continue
      }
      if (marker === marker.toUpperCase() && marker.length >= 3) {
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

function scaleEntriesForLang(lang: string): [string, number][] {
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

export function matchScaleAtStart(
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

export function matchUnitAtStart(text: string): { unit: TokenUnit; length: number } | undefined {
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

function isAccountingParenNegative(before: string, after: string, lang: string): boolean {
  const withoutSign = stripTrailingSign(before)
  const curr = matchCurrencyAtEnd(withoutSign)
  const withoutPrefix = curr ? withoutSign.slice(0, withoutSign.length - curr.length) : withoutSign
  if (!/\( *$/.test(withoutPrefix)) {
    return false
  }
  let rest = after
  for (let i = 0; i < 3; i++) {
    const trimmed = rest.trimStart()
    if (trimmed.startsWith(')') || /^[,;][^()]{0,40}\)/.test(trimmed)) {
      return true
    }
    const scale = matchScaleAtStart(rest, lang)
    if (scale) {
      rest = rest.slice(scale.length)
      continue
    }
    const unit = matchUnitAtStart(rest)
    if (unit) {
      rest = rest.slice(unit.length)
      continue
    }
    const suffixCurr = matchCurrencyAtStart(rest)
    if (suffixCurr) {
      rest = rest.slice(suffixCurr.length)
      continue
    }
    return false
  }
  const tail = rest.trimStart()
  return tail.startsWith(')') || /^[,;][^()]{0,40}\)/.test(tail)
}

export function extractNumericTokens(normalizedQuote: string, lang: string): NumericToken[] {
  const tokens: NumericToken[] = []
  for (const match of normalizedQuote.matchAll(/\d+(?:[.,]\d+)*/g)) {
    const span = match[0]
    const start = match.index
    const end = start + span.length
    const before = normalizedQuote.slice(0, start)
    const after = normalizedQuote.slice(end)
    if (/0[xX]$/.test(before) || /^[eE][+-]?\d/.test(after)) {
      continue
    }
    const charBefore = start > 0 ? normalizedQuote[start - 1] : ''
    if (/[a-zA-Z]/.test(charBefore) && !matchCurrencyAtEnd(before)) {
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

export function headerScales(quote: string, lang: string): number[] {
  const found = new Set<number>()
  const dicts =
    lang === 'en'
      ? [scaleEntriesForLang(lang)]
      : [scaleEntriesForLang(lang), scaleEntriesForLang('en')]
  const entries = dicts.flat().sort((a, b) => b[0].length - a[0].length)
  // Mask longer matches first so CJK substrings like 백/만 inside 백만 do not trigger false conflicts.
  let remaining = quote
  for (const [word, power] of entries) {
    const prefix = /^[a-z]/i.test(word) ? '\\b' : ''
    const suffix = /[a-z0-9]$/i.test(word) ? '\\b' : ''
    const re = new RegExp(
      `(?:\\bin\\s+${prefix}${escapeRegex(word)}${suffix}|\\([^)]*${prefix}${escapeRegex(word)}${suffix}[^)]*\\)|(?:단위|単位|单位|單位)\\s*[:：]?\\s*${escapeRegex(word)})`,
      'i'
    )
    if (re.test(remaining)) {
      found.add(power)
      remaining = remaining.replace(
        new RegExp(`${prefix}${escapeRegex(word)}${suffix}`, 'gi'),
        (match) => ' '.repeat(match.length)
      )
    }
  }
  return [...found]
}

export function headerCurrencies(quote: string): (readonly string[])[] {
  const found: (readonly string[])[] = []
  const re = /(?:\(\s*([^()]{1,40})\s*\)|\bin\s+([A-Za-z]{3,10})\b)/g
  for (const match of quote.matchAll(re)) {
    const segment = match[1] ?? match[2] ?? ''
    for (const [marker, codes] of SORTED_CURRENCY_MARKERS) {
      if (SYMBOL_PREFIX_CHARS.has(marker)) {
        if (segment.includes(marker)) {
          found.push(codes)
          break
        }
      } else if (/^[a-z]+$/i.test(marker)) {
        const flags = marker === marker.toUpperCase() && marker.length >= 3 ? '' : 'i'
        if (new RegExp(`\\b${escapeRegex(marker)}\\b`, flags).test(segment)) {
          found.push(codes)
          break
        }
      } else if (segment.includes(marker)) {
        found.push(codes)
        break
      }
    }
  }
  return found
}
