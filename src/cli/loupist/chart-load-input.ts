function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function buildChartLoadCommand(
  value: unknown,
  opts: {
    tf: string
    symbol?: string
    mode?: string
    expectedCursor?: number
    replace?: boolean
    source: string
    synthetic?: boolean
    previousClose?: number
    changeBasis?: string
    timezone?: string
  }
) {
  const data = isPlainRecord(value) && 'bars' in value ? value : undefined
  const inputQuote = data && isPlainRecord(data.quote) ? data.quote : undefined
  const quote =
    inputQuote || opts.previousClose !== undefined || opts.changeBasis !== undefined
      ? {
          ...inputQuote,
          ...(opts.previousClose !== undefined ? { referenceClose: opts.previousClose } : {}),
          ...(opts.changeBasis !== undefined ? { basis: opts.changeBasis } : {})
        }
      : undefined
  const inputTz =
    data && typeof data.sessionTimezone === 'string' ? data.sessionTimezone : undefined
  const sessionTimezone = opts.timezone ?? inputTz
  return {
    action: 'load' as const,
    tf: opts.tf,
    symbol: opts.symbol,
    mode: opts.mode,
    bars: data?.bars ?? value,
    expectedCursor: opts.expectedCursor,
    replace: opts.replace || undefined,
    source: opts.source,
    ...(opts.synthetic ? { synthetic: true } : {}),
    events: data && 'events' in data ? data.events : undefined,
    ...(quote ? { quote } : {}),
    ...(sessionTimezone !== undefined ? { sessionTimezone } : {})
  }
}
