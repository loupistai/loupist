import { LoupistDomainError } from './domain-error'
import type { DecimalPredicate } from './lens-wiki'

const decimalPattern = /^[+-]?\d+(?:\.\d+)?$/

export function exactDecimal(value: string) {
  return (
    value.length <= 130 && decimalPattern.test(value) && value.replace(/[+.-]/g, '').length <= 128
  )
}

type Fraction = { n: bigint; d: bigint }
function parse(value: string): Fraction {
  if (!exactDecimal(value)) {
    throw new LoupistDomainError('invalid_decimal')
  }
  const [integer, fraction = ''] = value.split('.')
  return { n: BigInt(integer + fraction), d: 10n ** BigInt(fraction.length) }
}
function compare(a: Fraction, b: Fraction) {
  return a.n * b.d - b.n * a.d
}
export function compareDecimals(a: string, b: string) {
  return compare(parse(a), parse(b))
}
export function testDecimal(
  left: string,
  predicate: DecimalPredicate,
  derived?: { op: 'ratio' | 'diff' | 'pct_change'; right: string }
) {
  let result = parse(left)
  if (derived) {
    const a = result
    const b = parse(derived.right)
    const diff = compare(a, b)
    if (derived.op === 'diff') {
      result = { n: diff, d: a.d * b.d }
    } else {
      if (!b.n) {
        return undefined
      }
      const denominator = b.n < 0n ? -b.n : b.n
      result = {
        n: derived.op === 'ratio' ? a.n * b.d * (b.n < 0n ? -1n : 1n) : diff * 100n,
        d: a.d * denominator
      }
    }
  }
  if (predicate.op === 'stale' || predicate.op === 'contested') {
    return undefined
  }
  if (predicate.op === 'between') {
    const min = compare(result, parse(predicate.min))
    const max = compare(result, parse(predicate.max))
    if (compareDecimals(predicate.min, predicate.max) > 0n) {
      throw new LoupistDomainError('invalid_range')
    }
    return predicate.inclusive === false ? min > 0n && max < 0n : min >= 0n && max <= 0n
  }
  const delta = compare(result, parse(predicate.decimal))
  switch (predicate.op) {
    case 'gt':
    case '>':
      return delta > 0n
    case 'lt':
    case '<':
      return delta < 0n
    case 'gte':
    case '>=':
      return delta >= 0n
    case 'lte':
    case '<=':
      return delta <= 0n
    case 'neq':
    case '!=':
      return delta !== 0n
    case 'eq':
    case '=':
      return delta === 0n
  }
}
