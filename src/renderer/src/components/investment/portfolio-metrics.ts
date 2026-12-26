import {
  decimalFormats,
  formatScaled,
  scaledDecimal,
  scaledSign,
  type DecimalSign
} from '../../../../shared/loupist/decimal'
export { formatExactQuantity, type DecimalSign } from '../../../../shared/loupist/decimal'
import type { PortfolioTotal } from '../../../../shared/loupist/portfolio'
import type { Position } from '../../../../shared/rpc-contract/loupist-params'
import { isRawFigi } from './watch-display'

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const HEX_HASH_RE = /^[a-f0-9]{24,}$/i

type Amount = Pick<PortfolioTotal, 'currency' | 'unit' | 'amount'>

export function portfolioUnit({ currency, unit }: Pick<Amount, 'currency' | 'unit'>): string {
  return currency && currency !== unit ? `${unit} (${currency})` : unit
}

function sumScaled(values: readonly string[]) {
  return values.reduce((sum, value) => sum + scaledDecimal(value), 0n)
}

export function decimalSign(values: readonly string[]): DecimalSign {
  return scaledSign(sumScaled(values))
}

export function exactTotal(values: string[], locale: string) {
  return formatScaled(sumScaled(values), locale)
}

export function formatPortfolioAmount(
  row: Amount,
  locale: string,
  options?: { signed?: boolean }
): string {
  const scaled = scaledDecimal(row.amount.value)
  const formatted = formatScaled(scaled, locale)
  const sign = options?.signed && scaled > 0n ? '+' : ''
  return `${sign}${formatted} ${portfolioUnit(row)}`
}

export function formatPortfolioTotals(
  rows: readonly (Amount | null | undefined)[],
  locale: string
) {
  const { totals, covered, count } = formatPortfolioTotalsWithTone(rows, locale)
  return { totals: totals.map(({ id, text }) => ({ id, text })), covered, count }
}

export function formatPortfolioTotalsWithTone(
  rows: readonly (Amount | null | undefined)[],
  locale: string
) {
  const groups = new Map<string, { label: string; sum: bigint }>()
  let covered = 0
  for (const row of rows) {
    if (!row) {
      continue
    }
    const key = JSON.stringify([row.currency, row.unit])
    const group = groups.get(key) ?? { label: portfolioUnit(row), sum: 0n }
    group.sum += scaledDecimal(row.amount.value)
    groups.set(key, group)
    covered++
  }
  const totals = Array.from(groups, ([id, { label, sum }]) => {
    const sign = scaledSign(sum)
    const formatted = formatScaled(sum, locale)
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
      invested: bigint
      cash: bigint
      hasCash: boolean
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
      invested: 0n,
      cash: 0n,
      hasCash: false,
      items: [],
      hasNegative: false
    }
    const scaled = scaledDecimal(val.amount.value)
    if (scaled < 0n) {
      group.hasNegative = true
    }
    if (row.isCash) {
      group.cash += scaled
      group.hasCash = true
    } else {
      group.invested += scaled
    }
    group.items.push({ id: row.positionId, scaled })
    groups.set(key, group)
  }

  const buckets: CurrencyAllocationBucket[] = []
  for (const [id, group] of groups) {
    const { cash: cashSum, invested: investedSum } = group
    const total = cashSum + investedSum
    const canPercent = total > 0n && !group.hasNegative
    const cashPct = canPercent ? Math.min(100, scaledRatioPercent(cashSum, total)) : 0
    const investedPct = canPercent ? Math.max(0, Math.round((100 - cashPct) * 10) / 10) : 0
    buckets.push({
      id,
      currencyLabel: group.label,
      totalText: `${formatScaled(total, locale)} ${group.label}`,
      investedText: `${formatScaled(group.invested, locale)} ${group.label}`,
      cashText: `${formatScaled(group.cash, locale)} ${group.label}`,
      investedPct: investedSum > 0n && canPercent ? investedPct : 0,
      cashPct: cashSum > 0n && canPercent ? cashPct : 0,
      hasCash: group.hasCash,
      count: group.items.length
    })
  }

  let singleCurrencyWeights: Map<string, number> | null = null
  if (groups.size === 1) {
    const only = groups.values().next().value
    if (only && !only.hasNegative) {
      const total = only.cash + only.invested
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
  const costScaled = scaledDecimal(cost.amount.value)
  if (costScaled <= 0n) {
    return null
  }
  const pnlScaled = scaledDecimal(pnl.amount.value)
  const absPnl = pnlScaled < 0n ? -pnlScaled : pnlScaled
  const basisPoints = (absPnl * 10000n + costScaled / 2n) / costScaled
  const sign = scaledSign(pnlScaled)
  const whole = basisPoints / 100n
  const frac = (basisPoints % 100n).toString().padStart(2, '0')
  const { format, decimal } = decimalFormats(locale)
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
