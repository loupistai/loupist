export type DecimalSign = 'positive' | 'negative' | 'flat'

function createFormats(locale: string) {
  const format = new Intl.NumberFormat(locale)
  return {
    format,
    decimal: format.formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.',
    price: new Intl.NumberFormat(locale, { maximumSignificantDigits: 12 }),
    exact: new Intl.NumberFormat(locale, { maximumSignificantDigits: 21 }),
    percent: new Intl.NumberFormat(locale, {
      style: 'percent',
      signDisplay: 'exceptZero',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })
  }
}

const formats = new Map<string, ReturnType<typeof createFormats>>()
export function decimalFormats(locale: string) {
  let value = formats.get(locale)
  if (!value) {
    value = createFormats(locale)
    if (formats.size >= 16) {
      const oldest = formats.keys().next()
      if (!oldest.done) {
        formats.delete(oldest.value)
      }
    }
    formats.set(locale, value)
  }
  return value
}

// The contract allows 128 digits including at least one before the decimal point.
const scale = 127
const precision = 10n ** BigInt(scale - 8)
const unit = 100000000n

export function scaledDecimal(value: string): bigint {
  const [whole, fraction = ''] = value.split('.')
  return BigInt(whole + fraction.padEnd(scale, '0'))
}

export function scaledSign(sum: bigint): DecimalSign {
  return sum > 0n ? 'positive' : sum < 0n ? 'negative' : 'flat'
}

export function formatScaled(sum: bigint, locale: string) {
  const magnitude = sum < 0n ? -sum : sum
  const { format, decimal } = decimalFormats(locale)
  if (magnitude > 0n && magnitude < precision) {
    return `${sum < 0n ? '> −' : '< '}0${decimal}00000001`
  }
  const rounded = (magnitude + precision / 2n) / precision
  const fraction = (rounded % unit).toString().padStart(8, '0').replace(/0+$/, '')
  return `${sum < 0n ? '−' : ''}${format.format(rounded / unit)}${fraction ? decimal + fraction : ''}`
}

export function formatExactQuantity(value: string, locale: string): string {
  const negative = value.startsWith('-')
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.')
  const integer = BigInt(whole || '0')
  const trimmed = fraction.replace(/0+$/, '')
  const { format, decimal } = decimalFormats(locale)
  const sign = negative && (integer > 0n || trimmed.length > 0) ? '−' : ''
  return `${sign}${format.format(integer)}${trimmed ? decimal + trimmed : ''}`
}
