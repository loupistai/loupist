import {
  CJK_CHAR_RE,
  SORTED_CURRENCY_MARKERS,
  SYMBOL_PREFIX_CHARS,
  WORD_END,
  WORD_START,
  isRateTokenUnit,
  type TokenUnit,
  type UnitKind
} from './research-record-figures-tables'
import {
  matchUnitAtStart,
  scaleEntriesForLang,
  scanTokenSuffix
} from './research-record-figures-suffix'
import { escapeRegex } from '../../shared/text/regex-escaping'

const HEADER_UNIT_PATTERNS: readonly [RegExp, TokenUnit][] = [
  [
    /(?:%|percent\b|pct\.?(?![a-z])|per cent\b|퍼센트|백분율|パーセント|百分比|porcentaje\b|prozent\b|pourcentage\b)/i,
    'percent'
  ],
  [
    /(?:basis points?\b|puntos? básicos?\b|basispunkte?\b|points? de base\b|基点|基點|bps\.?(?![a-z])|b\.p\.s\.?(?![a-z])|bp\.?(?![a-z])|베이시스\s*포인트)/i,
    'bps'
  ],
  [
    /(?:per[- ]share\b|\/ *share\b|\/ *sh\b|\/ *주|\/ *株|\/ *股|주당|一株当たり|1株当たり|一株あたり|1株あたり|每股|por acción\b|je aktie\b|par action\b)/i,
    'per_share'
  ],
  [
    /(?:\bshares?\b|주식수|천주|백만주|株数|千株|百万株|\bacciones\b|\baktien\b|\bactions\b)/i,
    'shares'
  ]
]

const CJK_UNIT = /(?:단위|単位|单位|單位)/
const UNIT_PREFIX = new RegExp(
  String.raw`(?:${CJK_UNIT.source}|${WORD_START}(?:units?|unidad(?:es)?|unités?|einheit(?:en)?))\s*[:：]\s*`,
  'iu'
)
const UNIT_HEADER_RE = new RegExp(UNIT_PREFIX.source + String.raw`([^\n,;()|]{1,40})`, 'giu')
const IMPLICIT_PREFIX = new RegExp(
  String.raw`(?:${WORD_START}(?:in|en)\s+|${CJK_UNIT.source}(?!\s*[:：])\s*)`,
  'giu'
)

// Without an explicit label, only consume recognized tokens directly after the prefix.
function* implicitHeaders(quote: string) {
  for (const match of quote.matchAll(IMPLICIT_PREFIX)) {
    const start = match.index + match[0].length
    const header = scanTokenSuffix(quote.slice(start, start + 80), 'en')
    const connector = header.scale && /^ +(?:(?:of|de) +|d['’])/i.exec(header.rest)
    if (connector && !header.unit) {
      header.unit = matchUnitAtStart(header.rest.slice(connector[0].length))?.unit
    }
    yield header
  }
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
    const prefix = /^[a-z]/i.test(word) ? WORD_START : ''
    const suffix = /[\p{Script=Latin}\p{N}]$/u.test(word) ? WORD_END : ''
    const token = `${prefix}${escapeRegex(word)}${suffix}`
    const re = new RegExp(
      `(?:(?:${IMPLICIT_PREFIX.source}|${UNIT_PREFIX.source})${token}|\\([^)]*${token}[^)]*\\))`,
      'iu'
    )
    if (re.test(remaining)) {
      found.add(power)
      remaining = remaining.replace(new RegExp(token, 'giu'), (match) => ' '.repeat(match.length))
    }
  }
  return [...found]
}

function matchSegmentCurrency(segment: string): readonly string[] | undefined {
  for (const [marker, codes] of SORTED_CURRENCY_MARKERS) {
    if (SYMBOL_PREFIX_CHARS.has(marker)) {
      if (segment.includes(marker)) {
        return codes
      }
      continue
    }
    if (/[a-z]/i.test(marker)) {
      const startBoundary = /^[\p{L}\p{N}]/u.test(marker) ? WORD_START : ''
      const endBoundary = /[\p{L}\p{N}]$/u.test(marker) ? WORD_END : ''
      const flags = /^[A-Z]{3,}$/.test(marker) ? 'u' : 'iu'
      if (new RegExp(`${startBoundary}${escapeRegex(marker)}${endBoundary}`, flags).test(segment)) {
        return codes
      }
      continue
    }
    if (marker === '元') {
      if (new RegExp(`元(?!${CJK_CHAR_RE.source})`).test(segment)) {
        return codes
      }
      continue
    }
    if (segment.includes(marker)) {
      return codes
    }
  }
  return undefined
}

function headerCurrencies(quote: string): (readonly string[])[] {
  const found: (readonly string[])[] = []
  for (const header of implicitHeaders(quote)) {
    found.push(...header.currencies, ...header.reportingCurrencies)
  }
  const patterns = [/\(\s*([^()]{1,80})\s*\)/g, UNIT_HEADER_RE]
  for (const re of patterns) {
    for (const match of quote.matchAll(re)) {
      const segment = (match[1] ?? '').trim()
      const hit = matchSegmentCurrency(segment)
      if (hit) {
        found.push(hit)
      }
    }
  }
  return found
}

function matchSegmentUnit(segment: string, allowBareCjkShare: boolean): TokenUnit | undefined {
  for (const [re, unit] of HEADER_UNIT_PATTERNS) {
    if (re.test(segment)) {
      return unit
    }
  }
  if (allowBareCjkShare && /(?:^|[\s:：])(?:주|株|股)$/.test(segment)) {
    return 'shares'
  }
  return undefined
}

function headerUnits(quote: string): TokenUnit[] {
  const found = new Set<TokenUnit>()
  for (const match of quote.matchAll(/\(\s*([^()]{1,80})\s*\)/g)) {
    const segment = match[1]
    const stripped = segment
      .replace(/1株(?:当たり|あたり)/g, '')
      .replace(/\b(?:FY\s*\d{2,4}|[QH][1-4])\b/gi, '')
      .replace(/\b(?:19|20)\d{2}\b(?!\s*(?:%|bps?\b|percent\b|pct\.?\b|x\b|×))/gi, '')
    if (/\d/.test(stripped)) {
      continue
    }
    if (/^(?:x|×)$/i.test(segment.trim())) {
      found.add('multiple')
      continue
    }
    const unit = matchSegmentUnit(segment, false)
    if (unit) {
      found.add(unit)
    }
  }
  for (const match of quote.matchAll(UNIT_HEADER_RE)) {
    const unit = matchSegmentUnit(match[1].trim(), true)
    if (unit) {
      found.add(unit)
    }
  }
  for (const { unit } of implicitHeaders(quote)) {
    if (unit) {
      found.add(unit)
    }
  }
  return [...found]
}

export function detectPrefixUnit(
  prefix: string
): { unit: TokenUnit; inferred: boolean } | undefined {
  if (
    /(?:주당|一株当たり|1株当たり|一株あたり|1株あたり|每股|per[- ]share\b|\/ *sh\b|\/ *share\b|por acción\b|je aktie\b|par action\b)[\s:：]*$/i.test(
      prefix
    )
  ) {
    return { unit: 'per_share', inferred: false }
  }
  if (/(?:주당|一株当たり|1株当たり|一株あたり|1株あたり|每股)[^0-9.,;!?()]{0,20}$/.test(prefix)) {
    return { unit: 'per_share', inferred: true }
  }
  if (/(?<![0-9])%[\s:：]*$/.test(prefix)) {
    return { unit: 'percent', inferred: false }
  }
  return undefined
}

function unitMatchesExpected(
  unit: TokenUnit,
  expectedUnitKind: UnitKind,
  expectedUnit: string
): boolean {
  if (unit === 'percent') {
    return expectedUnitKind === 'percent'
  }
  if (unit === 'shares') {
    return expectedUnitKind === 'shares'
  }
  if (unit === 'per_share') {
    return expectedUnitKind === 'per_share'
  }
  if (unit === 'bps') {
    return expectedUnitKind === 'custom' && /^bps?$/i.test(expectedUnit.trim())
  }
  return expectedUnitKind === 'custom'
}

export function isExpectedRateUnit(expectedUnitKind: UnitKind, expectedUnit: string): boolean {
  return (
    expectedUnitKind === 'percent' ||
    (expectedUnitKind === 'custom' &&
      /^(?:bps?|b\.p\.s\.?|basis\s+points?|pct\.?|per\s+cent|percentage|퍼센트|베이시스\s*포인트)$/i.test(
        expectedUnit.normalize('NFKC').trim()
      ))
  )
}

export function resolveEffectiveTokenUnit(
  after: string,
  tokenUnit: TokenUnit | undefined,
  inferredUnit = false
): { effectiveUnit: TokenUnit | undefined; adjacentAfter: string } {
  const adjacentAfter = /^\s*\([^()]{1,80}\)/.exec(after)?.[0] ?? ''
  const adjacentAfterUnit = inferredUnit ? headerUnits(adjacentAfter)[0] : undefined
  return { effectiveUnit: adjacentAfterUnit ?? tokenUnit, adjacentAfter }
}

export function matchesUnitAndCurrencyHeaders(
  quote: string,
  before: string,
  after: string,
  currencyChecks: readonly (readonly string[])[],
  tokenUnit: TokenUnit | undefined,
  row: {
    expectedUnitKind: UnitKind
    expectedUnit: string
    expectedCurrency: string | undefined
  },
  inferredUnit = false,
  reportingCurrencies: readonly (readonly string[])[] = []
): boolean {
  const { effectiveUnit, adjacentAfter } = resolveEffectiveTokenUnit(after, tokenUnit, inferredUnit)
  const isRateUnit = isRateTokenUnit(effectiveUnit)
  const effectiveCurrencyChecks = isRateUnit
    ? currencyChecks
    : [...currencyChecks, ...reportingCurrencies]
  const optionalCurrencies = isRateUnit ? reportingCurrencies : []
  const quoteHeaderUnits = effectiveUnit === undefined ? headerUnits(quote) : []
  if (effectiveUnit !== undefined) {
    if (!unitMatchesExpected(effectiveUnit, row.expectedUnitKind, row.expectedUnit)) {
      return false
    }
  } else if (quoteHeaderUnits.length > 0) {
    const adjacentUnits = [...headerUnits(before), ...headerUnits(adjacentAfter)]
    const enforced =
      effectiveCurrencyChecks.length > 0
        ? [...quoteHeaderUnits.filter((u) => u === 'per_share'), ...adjacentUnits]
        : quoteHeaderUnits
    if (
      enforced.length > 0 &&
      !enforced.some((u) => unitMatchesExpected(u, row.expectedUnitKind, row.expectedUnit))
    ) {
      return false
    }
  }
  const { expectedCurrency } = row
  if (effectiveCurrencyChecks.length > 0) {
    return (
      !!expectedCurrency &&
      effectiveCurrencyChecks.every((codes) => codes.includes(expectedCurrency))
    )
  }
  if (optionalCurrencies.length > 0) {
    return (
      !expectedCurrency || optionalCurrencies.every((codes) => codes.includes(expectedCurrency))
    )
  }
  const headers = headerCurrencies(quote)
  if (expectedCurrency) {
    return headers.length === 0 || headers.some((codes) => codes.includes(expectedCurrency))
  }
  return effectiveUnit !== undefined || quoteHeaderUnits.length > 0 || headers.length === 0
}
