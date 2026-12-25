import type { PortfolioTotal } from '../../../../shared/loupist/portfolio'
import type { Position } from '../../../../shared/rpc-contract/loupist-params'
import { isRawFigi } from './watch-display'

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const HEX_HASH_RE = /^[a-f0-9]{24,}$/i

export type DecimalSign = 'positive' | 'negative' | 'flat'

type Amount = Pick<PortfolioTotal, 'currency' | 'unit' | 'amount'>

export function portfolioUnit({ currency, unit }: Pick<Amount, 'currency' | 'unit'>): string {
  return currency && currency !== unit ? `${unit} (${currency})` : unit
}

function sumScaled(values: readonly string[]): bigint {
  const scale = 127
  let sum = 0n
  for (const value of values) {
    const negative = value.startsWith('-')
    const unsigned = negative ? value.slice(1) : value
    const [whole, fraction = ''] = unsigned.split('.')
    const scaled = BigInt(`${whole}${fraction.padEnd(scale, '0')}`)
    sum += negative ? -scaled : scaled
  }
  return sum
}

export function decimalSign(values: readonly string[]): DecimalSign {
  const sum = sumScaled(values)
  if (sum > 0n) {
    return 'positive'
  }
  if (sum < 0n) {
    return 'negative'
  }
  return 'flat'
}

export function exactTotal(values: string[], locale: string) {
  const sum = sumScaled(values)
  const magnitude = sum < 0n ? -sum : sum
  const precision = 10n ** 119n
  const unit = 100000000n
  const rounded = (magnitude + precision / 2n) / precision
  const format = new Intl.NumberFormat(locale)
  const decimal = format.formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.'
  const fraction = (rounded % unit).toString().padStart(8, '0').replace(/0+$/, '')
  if (magnitude > 0n && magnitude < precision) {
    return `${sum < 0n ? '> −' : '< '}0${decimal}00000001`
  }
  return `${sum < 0n ? '−' : ''}${format.format(rounded / unit)}${fraction ? decimal + fraction : ''}`
}

export function formatExactQuantity(value: string, locale: string): string {
  const negative = value.startsWith('-')
  const unsigned = negative ? value.slice(1) : value
  const [whole, fraction = ''] = unsigned.split('.')
  const trimmedFraction = fraction.replace(/0+$/, '')
  const format = new Intl.NumberFormat(locale)
  const decimal = format.formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.'
  const sign = negative && (BigInt(whole || '0') > 0n || trimmedFraction.length > 0) ? '−' : ''
  return `${sign}${format.format(BigInt(whole || '0'))}${trimmedFraction ? decimal + trimmedFraction : ''}`
}

export function formatPortfolioAmount(
  row: Amount,
  locale: string,
  options?: { signed?: boolean }
): string {
  const formatted = exactTotal([row.amount.value], locale)
  const sign = options?.signed && decimalSign([row.amount.value]) === 'positive' ? '+' : ''
  return `${sign}${formatted} ${portfolioUnit(row)}`
}

export function formatPortfolioTotals(
  rows: readonly (Amount | null | undefined)[],
  locale: string
) {
  const groups = new Map<string, { label: string; values: string[] }>()
  let covered = 0
  for (const row of rows) {
    if (!row) {
      continue
    }
    const key = JSON.stringify([row.currency, row.unit])
    const group = groups.get(key) ?? { label: portfolioUnit(row), values: [] }
    group.values.push(row.amount.value)
    groups.set(key, group)
    covered++
  }
  const totals = Array.from(groups, ([id, { label, values }]) => ({
    id,
    text: `${exactTotal(values, locale)} ${label}`
  }))
  return { totals, covered, count: rows.length }
}

export function formatPortfolioTotalsWithTone(
  rows: readonly (Amount | null | undefined)[],
  locale: string
) {
  const groups = new Map<string, { label: string; values: string[] }>()
  let covered = 0
  for (const row of rows) {
    if (!row) {
      continue
    }
    const key = JSON.stringify([row.currency, row.unit])
    const group = groups.get(key) ?? { label: portfolioUnit(row), values: [] }
    group.values.push(row.amount.value)
    groups.set(key, group)
    covered++
  }
  const totals = Array.from(groups, ([id, { label, values }]) => {
    const sign = decimalSign(values)
    const formatted = exactTotal(values, locale)
    return {
      id,
      label,
      sign,
      text: `${formatted} ${label}`,
      signedText: `${sign === 'positive' ? '+' : ''}${formatted} ${label}`
    }
  })
  return { totals, covered, count: rows.length }
}

function positionEffectiveValuation(row: Position): Amount | null {
  if (row.valuation) {
    return row.valuation
  }
  if (row.isCash && row.currency) {
    return { amount: row.quantity, currency: row.currency, unit: row.unit }
  }
  return null
}

function scaledRatioPercent(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) {
    return 0
  }
  const tenths = (numerator * 1000n + denominator / 2n) / denominator
  return Number(tenths) / 10
}

export type CurrencyAllocationBucket = {
  id: string
  currencyLabel: string
  totalText: string
  investedText: string
  cashText: string
  investedPct: number
  cashPct: number
  hasCash: boolean
  count: number
}

/** Groups valuations strictly by (currency, unit) without fabricating cross-currency FX rates. */
export function computePortfolioAllocation(
  positions: readonly Position[],
  locale: string
): {
  buckets: CurrencyAllocationBucket[]
  singleCurrencyWeights: Map<string, number> | null
} {
  const groups = new Map<
    string,
    {
      label: string
      invested: string[]
      cash: string[]
      items: { id: string; scaled: bigint }[]
      hasNegative: boolean
    }
  >()
  for (const row of positions) {
    const val = positionEffectiveValuation(row)
    if (!val) {
      continue
    }
    const key = JSON.stringify([val.currency, val.unit])
    const group = groups.get(key) ?? {
      label: portfolioUnit(val),
      invested: [],
      cash: [],
      items: [],
      hasNegative: false
    }
    const scaled = sumScaled([val.amount.value])
    if (scaled < 0n) {
      group.hasNegative = true
    }
    if (row.isCash) {
      group.cash.push(val.amount.value)
    } else {
      group.invested.push(val.amount.value)
    }
    group.items.push({ id: row.positionId, scaled })
    groups.set(key, group)
  }

  const buckets: CurrencyAllocationBucket[] = []
  for (const [id, group] of groups) {
    const allValues = [...group.invested, ...group.cash]
    const total = sumScaled(allValues)
    const cashSum = sumScaled(group.cash)
    const investedSum = sumScaled(group.invested)
    const canPercent = total > 0n && !group.hasNegative
    const cashPct = canPercent ? Math.min(100, scaledRatioPercent(cashSum, total)) : 0
    const investedPct = canPercent ? Math.max(0, Math.round((100 - cashPct) * 10) / 10) : 0
    buckets.push({
      id,
      currencyLabel: group.label,
      totalText: `${exactTotal(allValues, locale)} ${group.label}`,
      investedText: `${exactTotal(group.invested, locale)} ${group.label}`,
      cashText: `${exactTotal(group.cash, locale)} ${group.label}`,
      investedPct: investedSum > 0n && canPercent ? investedPct : 0,
      cashPct: cashSum > 0n && canPercent ? cashPct : 0,
      hasCash: group.cash.length > 0,
      count: group.items.length
    })
  }

  let singleCurrencyWeights: Map<string, number> | null = null
  if (groups.size === 1) {
    const only = groups.values().next().value
    if (only && !only.hasNegative) {
      const total = only.items.reduce((acc, item) => acc + item.scaled, 0n)
      if (total > 0n) {
        singleCurrencyWeights = new Map()
        for (const item of only.items) {
          singleCurrencyWeights.set(item.id, scaledRatioPercent(item.scaled, total))
        }
      }
    }
  }

  return { buckets, singleCurrencyWeights }
}

/** Deterministic BigInt return percentage when unrealized P&L and positive cost basis share (currency, unit). */
export function computePositionReturnPct(
  row: Position,
  locale: string
): { text: string; sign: DecimalSign } | null {
  const pnl = row.unrealizedPnl
  const cost = row.costBasis
  if (!pnl || !cost || pnl.currency !== cost.currency || pnl.unit !== cost.unit) {
    return null
  }
  const costScaled = sumScaled([cost.amount.value])
  if (costScaled <= 0n) {
    return null
  }
  const pnlScaled = sumScaled([pnl.amount.value])
  const absPnl = pnlScaled < 0n ? -pnlScaled : pnlScaled
  const basisPoints = (absPnl * 10000n + costScaled / 2n) / costScaled
  const sign: DecimalSign = pnlScaled > 0n ? 'positive' : pnlScaled < 0n ? 'negative' : 'flat'
  const whole = basisPoints / 100n
  const frac = (basisPoints % 100n).toString().padStart(2, '0')
  const format = new Intl.NumberFormat(locale)
  const decimal = format.formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.'
  const prefix = sign === 'positive' ? '+' : sign === 'negative' ? '−' : ''
  return {
    text: `${prefix}${format.format(whole)}${decimal}${frac}%`,
    sign
  }
}

export function formatPositionMeta(row: Position): string {
  const showId =
    row.positionId.toLowerCase() !== row.name.toLowerCase() &&
    !(row.isCash && row.positionId.toUpperCase() === row.currency) &&
    !row.positionId.startsWith('watch:') &&
    !UUID_RE.test(row.positionId) &&
    !HEX_HASH_RE.test(row.positionId) &&
    !isRawFigi(row.positionId)
  return [row.market, showId ? row.positionId : null].filter(Boolean).join(' · ')
}
