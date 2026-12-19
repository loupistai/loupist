import {
  CJK_CHAR_RE,
  SCALES_BY_LANG,
  SCALE_ABBR_ATTACHED,
  SCALE_ABBR_SPACED,
  SORTED_CURRENCY_MARKERS,
  TOKEN_UNIT_PATTERNS,
  isRateTokenUnit,
  type TokenUnit
} from './research-record-figures-tables'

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
): { power: number; length: number; word: string } | undefined {
  const lower = trimmedStart.toLowerCase()
  for (const [word, power] of entries) {
    if (!lower.startsWith(word)) {
      continue
    }
    if (/^[a-z]/i.test(word) && /[a-z0-9]/i.test(trimmedStart[word.length] ?? '')) {
      continue
    }
    return { power, length: leadingSpaces + word.length, word }
  }
  return undefined
}

function matchScaleWordAtStart(
  text: string,
  lang: string
): { power: number; length: number; word: string; leadingSpaces: number } | undefined {
  const trimmedStart = text.replace(/^ +/, '')
  const leadingSpaces = text.length - trimmedStart.length
  const preferred = matchScaleInDict(trimmedStart, leadingSpaces, scaleEntriesForLang(lang))
  if (preferred) {
    return { ...preferred, leadingSpaces }
  }
  for (const [otherLang, dict] of Object.entries(SCALES_BY_LANG)) {
    if (otherLang === lang) {
      continue
    }
    const entries = Object.entries(dict).sort((a, b) => b[0].length - a[0].length)
    const hit = matchScaleInDict(trimmedStart, leadingSpaces, entries)
    if (hit) {
      return { ...hit, leadingSpaces }
    }
  }
  return undefined
}

function matchScaleAtStart(
  text: string,
  lang: string
): { power: number; length: number } | undefined {
  const wordHit = matchScaleWordAtStart(text, lang)
  if (wordHit) {
    return wordHit
  }
  const trimmedStart = text.replace(/^ +/, '')
  const leadingSpaces = text.length - trimmedStart.length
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

function matchTrailingScale(
  text: string,
  lang: string
): { power: number; length: number } | undefined {
  const matched = matchScaleWordAtStart(text, lang)
  if (!matched) {
    return undefined
  }
  if (matched.leadingSpaces > 0 && CJK_CHAR_RE.test(matched.word)) {
    const after = text.slice(matched.length)
    const nextChar = after[0] ?? ''
    if (
      CJK_CHAR_RE.test(nextChar) &&
      !matchScaleWordAtStart(after, lang) &&
      !matchCurrencyAtStart(after) &&
      !matchUnitAtStart(after)
    ) {
      return undefined
    }
  }
  return { power: matched.power, length: matched.length }
}

function matchUnresolvedTenScale(text: string, lang: string): number | undefined {
  const match = /^ *(?:십|十|拾)/.exec(text)
  if (!match) {
    return undefined
  }
  const after = text.slice(match[0].length)
  const trailing = matchTrailingScale(after, lang)
  if (!trailing || !CJK_CHAR_RE.test(after.trimStart()[0] ?? '')) {
    return undefined
  }
  return match[0].length + trailing.length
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

export function scanTokenSuffix(after: string, lang: string) {
  let rest = after
  let scale: number | undefined
  let unresolvedScale = false
  let unit: TokenUnit | undefined
  const currencies: (readonly string[])[] = []
  const reportingCurrencies: (readonly string[])[] = []

  for (let i = 0; i < 3; i++) {
    if (!rest || /^[.,;:!?)\]]/.test(rest.trimStart())) {
      break
    }
    if (scale === undefined && !unresolvedScale && !isRateTokenUnit(unit)) {
      const matchedScale = matchScaleAtStart(rest, lang)
      if (matchedScale) {
        scale = matchedScale.power
        rest = rest.slice(matchedScale.length)
        let trailing = matchTrailingScale(rest, lang)
        while (trailing) {
          unresolvedScale = true
          rest = rest.slice(trailing.length)
          trailing = matchTrailingScale(rest, lang)
        }
        continue
      }
      const tenLength = matchUnresolvedTenScale(rest, lang)
      if (tenLength !== undefined) {
        unresolvedScale = true
        rest = rest.slice(tenLength)
        let trailing = matchTrailingScale(rest, lang)
        while (trailing) {
          rest = rest.slice(trailing.length)
          trailing = matchTrailingScale(rest, lang)
        }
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
        if (connector[0].trim().toLowerCase() === 'in') {
          reportingCurrencies.push(connCurr.codes)
        } else {
          currencies.push(connCurr.codes)
        }
        rest = afterConn.slice(connCurr.length)
        continue
      }
    }
    break
  }

  return { scale, unresolvedScale, unit, currencies, reportingCurrencies, rest }
}
