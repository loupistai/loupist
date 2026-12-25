import { figureLanguage, isRateTokenUnit, type UnitKind } from './research-record-figures-tables'
import {
  matchesUnitAndCurrencyHeaders,
  resolveEffectiveTokenUnit
} from './research-record-figures-headers'
import { matchCurrencyAtEnd, scanTokenSuffix } from './research-record-figures-suffix'
import type { NumericToken } from './research-record-figures-tokens'

const COMPOUND_SCALES_BY_LANG: Record<string, readonly { word: string; power: number }[]> = {
  ko: [
    { word: '조', power: 12 },
    { word: '억', power: 8 },
    { word: '만', power: 4 }
  ],
  ja: [
    { word: '兆', power: 12 },
    { word: '億', power: 8 },
    { word: '万', power: 4 }
  ],
  'zh-Hans': [
    { word: '亿', power: 8 },
    { word: '万', power: 4 }
  ],
  'zh-Hant': [
    { word: '億', power: 8 },
    { word: '萬', power: 4 }
  ]
}

export type CompoundAsianAmount = {
  startPrefixEnd: number
  endOfLastToken: number
  sumInt: bigint
  negative: boolean
  unresolvedSign: boolean
}

function matchDirectMyriadScale(
  after: string,
  scales: readonly { word: string; power: number }[]
): { power: number; endOffset: number } | undefined {
  const trimmed = after.replace(/^ +/, '')
  const leading = after.length - trimmed.length
  for (const entry of scales) {
    if (trimmed.startsWith(entry.word)) {
      return { power: entry.power, endOffset: leading + entry.word.length }
    }
  }
  return undefined
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n)
}

export function exactScaledBigIntEqual(
  sumInt: bigint,
  expectedMagnitude: string,
  expectedPower: number
): boolean {
  const parts = expectedMagnitude.split('.')
  if (parts.length > 2) {
    return false
  }
  const intPart = parts[0]
  const fracPart = parts[1] ?? ''
  if (!/^\d+$/.test(intPart) || (fracPart && !/^\d+$/.test(fracPart))) {
    return false
  }
  if (expectedPower >= fracPart.length) {
    const scaled = BigInt(`${intPart}${fracPart}${'0'.repeat(expectedPower - fracPart.length)}`)
    return sumInt === scaled
  }
  const scaled = BigInt(`${intPart}${fracPart}`)
  const shift = fracPart.length - expectedPower
  return sumInt * pow10(shift) === scaled
}

function tokenIsPlainInteger(token: NumericToken): boolean {
  return !token.magnitude.includes('.') && /^\d+$/.test(token.magnitude)
}

function hasOpenAccountingParen(before: string): boolean {
  return /\([ \n]*$/.test(before)
}

function isSimpleUnresolvedParen(token: NumericToken, before: string): boolean {
  return (
    token.unresolvedSign && hasOpenAccountingParen(before) && !/[+±∓\p{Dash}][ \n]*$/u.test(before)
  )
}

export function extractCompoundAsianAmounts(
  flatQuote: string,
  tokens: readonly NumericToken[],
  lang: string
): { memberIndices: Set<number>; compounds: CompoundAsianAmount[] } {
  const scales = COMPOUND_SCALES_BY_LANG[figureLanguage(lang)]
  const memberIndices = new Set<number>()
  const compounds: CompoundAsianAmount[] = []
  if (!scales) {
    return { memberIndices, compounds }
  }

  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i]
    const firstBefore = flatQuote.slice(0, first.prefixEnd)
    const openParen = hasOpenAccountingParen(firstBefore)
    if (
      !tokenIsPlainInteger(first) ||
      (first.unresolvedSign && !isSimpleUnresolvedParen(first, firstBefore))
    ) {
      continue
    }
    const firstScale = matchDirectMyriadScale(flatQuote.slice(first.end), scales)
    if (!firstScale) {
      continue
    }
    const firstSuffix = scanTokenSuffix(flatQuote.slice(first.end), lang)
    if (firstSuffix.unresolvedScale || firstSuffix.scale !== firstScale.power) {
      continue
    }

    let sumInt = BigInt(first.magnitude) * pow10(firstScale.power)
    let prevPower = firstScale.power
    let prevScaleEnd = first.end + firstScale.endOffset
    let lastIdx = i

    while (lastIdx + 1 < tokens.length) {
      const next = tokens[lastIdx + 1]
      const gap = flatQuote.slice(prevScaleEnd, next.prefixEnd)
      if (!/^ *$/.test(gap) || next.negative || next.unresolvedSign) {
        break
      }
      if (!tokenIsPlainInteger(next)) {
        break
      }
      const nextScale = matchDirectMyriadScale(flatQuote.slice(next.end), scales)
      if (!nextScale || nextScale.power >= prevPower) {
        break
      }
      const nextSuffix = scanTokenSuffix(flatQuote.slice(next.end), lang)
      if (nextSuffix.unresolvedScale || nextSuffix.scale !== nextScale.power) {
        break
      }
      const nextVal = BigInt(next.magnitude)
      const maxPart = pow10(prevPower - nextScale.power)
      if (nextVal >= maxPart) {
        break
      }
      sumInt += nextVal * pow10(nextScale.power)
      prevPower = nextScale.power
      prevScaleEnd = next.end + nextScale.endOffset
      lastIdx++
    }

    if (lastIdx === i) {
      continue
    }

    const last = tokens[lastIdx]
    const lastSuffix = scanTokenSuffix(flatQuote.slice(last.end), lang)
    let negative = first.negative
    let unresolvedSign = false
    if (openParen) {
      if (!lastSuffix.unresolvedScale && lastSuffix.rest.trimStart().startsWith(')')) {
        negative = sumInt !== 0n
      } else {
        unresolvedSign = true
      }
    } else if (first.unresolvedSign) {
      unresolvedSign = true
    }

    for (let k = i; k <= lastIdx; k++) {
      memberIndices.add(k)
    }
    compounds.push({
      startPrefixEnd: first.prefixEnd,
      endOfLastToken: last.end,
      sumInt,
      negative,
      unresolvedSign
    })
    i = lastIdx
  }

  return { memberIndices, compounds }
}

export function matchesCompoundAsianAmount(
  flatQuote: string,
  compounds: readonly CompoundAsianAmount[],
  expected: { magnitude: string; negative: boolean },
  row: {
    lang: string
    expectedPower: number
    expectedUnitKind: UnitKind
    expectedUnit: string
    expectedCurrency: string | undefined
  }
): boolean {
  return compounds.some((compound) => {
    if (
      compound.unresolvedSign ||
      (expected.magnitude !== '0' && compound.negative !== expected.negative) ||
      !exactScaledBigIntEqual(compound.sumInt, expected.magnitude, row.expectedPower)
    ) {
      return false
    }
    const before = flatQuote.slice(0, compound.startPrefixEnd)
    const suffix = scanTokenSuffix(flatQuote.slice(compound.endOfLastToken), row.lang)
    if (suffix.unresolvedScale) {
      return false
    }
    const prefixCurrency = matchCurrencyAtEnd(before)
    const currencyChecks: (readonly string[])[] = []
    if (prefixCurrency) {
      currencyChecks.push(prefixCurrency.codes)
    }
    currencyChecks.push(...suffix.currencies)
    const { effectiveUnit } = resolveEffectiveTokenUnit(suffix.rest, suffix.unit, false)
    if (isRateTokenUnit(effectiveUnit)) {
      return false
    }
    return matchesUnitAndCurrencyHeaders(
      flatQuote,
      before,
      suffix.rest,
      currencyChecks,
      suffix.unit,
      {
        expectedUnitKind: row.expectedUnitKind,
        expectedUnit: row.expectedUnit,
        expectedCurrency: row.expectedCurrency
      },
      false,
      suffix.reportingCurrencies
    )
  })
}
