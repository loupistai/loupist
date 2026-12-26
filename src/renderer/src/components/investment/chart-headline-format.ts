import type { Translate } from '@/i18n/use-translate'
import {
  isIntraday,
  normalizeSessionTimezone,
  type ChartSummary,
  type HeadlineQuote,
  type QuoteBasis,
  type QuoteSession
} from '../../../../shared/chart'
import type { WatchEntry, WatchQuote } from '../../../../shared/desktop-assets'
import { decimalFormats } from '../../../../shared/loupist/decimal'
import type { Timeframe } from '../../../../shared/rpc-contract/chart-params'
import { isListingId, watchChartId } from '../../../../shared/watch-listing'

const dateFormats = new Map<string, Intl.DateTimeFormat>()
const timeOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
const dateOptions = { year: 'numeric', month: '2-digit', day: '2-digit' } as const
const styles = {
  date: dateOptions,
  intraday: { ...dateOptions, ...timeOptions },
  zone: { timeZoneName: 'short' },
  freshness: { month: 'short', day: 'numeric', ...timeOptions }
} as const

function dateFormat(locale: string, timeZone: string, style: keyof typeof styles) {
  const key = `${locale}:${timeZone}:${style}`
  let formatter = dateFormats.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { timeZone, ...styles[style] })
    if (dateFormats.size >= 64) {
      const oldest = dateFormats.keys().next()
      if (!oldest.done) {
        dateFormats.delete(oldest.value)
      }
    }
    dateFormats.set(key, formatter)
  }
  return formatter
}

export function shortTimezoneLabel(locale: string, ms: number, sessionTimezone?: string): string {
  const tz = normalizeSessionTimezone(sessionTimezone) ?? 'UTC'
  const part = dateFormat(locale, tz, 'zone')
    .formatToParts(ms)
    .find((entry) => entry.type === 'timeZoneName')
  return part?.value || tz
}

export function formatChartTime(
  locale: string,
  ms: number,
  tf: Timeframe,
  sessionTimezone?: string
): string {
  if (!isIntraday(tf)) {
    return dateFormat(locale, 'UTC', 'date').format(ms)
  }
  return dateFormat(locale, normalizeSessionTimezone(sessionTimezone) ?? 'UTC', 'intraday').format(
    ms
  )
}

export function formatChartTimeWithZone(
  locale: string,
  ms: number,
  tf: Timeframe,
  sessionTimezone?: string
) {
  const stamp = formatChartTime(locale, ms, tf, sessionTimezone)
  return isIntraday(tf) ? `${stamp} ${shortTimezoneLabel(locale, ms, sessionTimezone)}` : stamp
}

export function formatFreshnessStamp(locale: string, ms: number, sessionTimezone?: string): string {
  return dateFormat(locale, normalizeSessionTimezone(sessionTimezone) ?? 'UTC', 'freshness').format(
    ms
  )
}

export function formatHeadlineBasisTag(
  t: Translate,
  basis?: QuoteBasis,
  session?: QuoteSession,
  period?: Timeframe
): string | undefined {
  if (session === 'pre') {
    return t('investment.chart.sessionPre', 'Pre')
  }
  if (session === 'post') {
    return t('investment.chart.sessionPost', 'Post')
  }
  switch (basis) {
    case '24h':
      return t('investment.chart.basis24h', '24h')
    case 'utc_day':
      return t('investment.chart.basisUtc', 'UTC')
    case 'period':
      return period ?? t('investment.chart.basisPeriod', 'Period')
    case 'open':
      return t('investment.chart.basisOpen', 'Open')
    case 'prev_close':
    case 'prior_day':
    case undefined:
      return undefined
  }
}

function basisLabel(t: Translate, basis?: QuoteBasis, period?: Timeframe): string {
  switch (basis) {
    case '24h':
      return t('investment.chart.ref24h', 'Rolling 24h reference')
    case 'utc_day':
      return t('investment.chart.refUtcDay', 'Prior UTC day close')
    case 'prior_day':
      return t('investment.chart.refPriorDay', 'Prior day close')
    case 'period':
      return t('investment.chart.refPeriod', 'Prior {{period}} close', { period: period ?? '' })
    case 'open':
      return t('investment.chart.refOpen', 'Session open')
    case 'prev_close':
    case undefined:
      return t('investment.chart.refPrevClose', 'Previous close')
  }
}

export function formatHeadlineTooltip(
  t: Translate,
  locale: string,
  headline: Pick<HeadlineQuote, 'basis' | 'session' | 'period' | 'referenceClose' | 'observedMs'>,
  sessionTimezone?: string
): string {
  const parts = [basisLabel(t, headline.basis, headline.period)]
  if (headline.referenceClose !== undefined && Number.isFinite(headline.referenceClose)) {
    parts.push(decimalFormats(locale).price.format(headline.referenceClose))
  }
  if (headline.session) {
    parts.push(
      headline.session === 'pre'
        ? t('investment.chart.sessionPreLong', 'Pre-market')
        : headline.session === 'post'
          ? t('investment.chart.sessionPostLong', 'After-hours')
          : headline.session === 'closed'
            ? t('investment.chart.sessionClosed', 'Closed')
            : t('investment.chart.sessionRegular', 'Regular session')
    )
  }
  if (headline.observedMs > 0) {
    parts.push(
      `${formatFreshnessStamp(locale, headline.observedMs, sessionTimezone)} ${shortTimezoneLabel(locale, headline.observedMs, sessionTimezone)}`
    )
  }
  return parts.join(' · ')
}

export function boundedFractionDigits(value: number, maxCap = 8): number {
  const abs = Math.abs(value)
  if (!Number.isFinite(abs) || abs === 0 || abs >= 100) {
    return 2
  }
  if (abs >= 1) {
    return 4
  }
  if (abs >= 0.01) {
    return 6
  }
  return maxCap
}

export function formatSignedDelta(
  delta: number,
  percent: number | undefined,
  locale: string
): string {
  const maxDigits = boundedFractionDigits(delta)
  const rounded = Number(delta.toFixed(maxDigits))
  const amount = rounded.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: maxDigits,
    signDisplay: 'exceptZero'
  })
  if (percent == null || !Number.isFinite(percent)) {
    return amount
  }
  const pct = decimalFormats(locale).percent.format(percent / 100)
  return `${amount} (${pct})`
}

export function watchChartFallbackQuotes(
  entries: readonly WatchEntry[],
  charts: readonly ChartSummary[]
): Record<string, WatchQuote> {
  if (!entries.length || !charts.length) {
    return {}
  }
  const byId = new Map(charts.map((chart) => [chart.id, chart]))
  const tickers = entries.map((entry) =>
    (entry.asset.candidate?.ticker || entry.asset.ticker || entry.asset.name).trim().toUpperCase()
  )
  const counts = new Map<string, number>()
  for (const ticker of tickers) {
    counts.set(ticker, (counts.get(ticker) ?? 0) + 1)
  }
  const fallback: Record<string, WatchQuote> = {}
  for (const [i, entry] of entries.entries()) {
    if (entry.quote || entry.status === 'missing' || entry.status === 'changed') {
      continue
    }
    const chartId = watchChartId(entry)
    if (!isListingId(chartId) && (counts.get(tickers[i]) ?? 0) > 1) {
      continue
    }
    const chart = byId.get(chartId)
    if (!chart || chart.sample || chart.close == null || !Number.isFinite(chart.close)) {
      continue
    }
    fallback[entry.id] = {
      source: 'chart',
      price: chart.close,
      observedMs: chart.observedMs ?? chart.updatedAt,
      stale: true,
      ...(chart.delta !== undefined ? { changePercent: chart.delta } : {}),
      ...(chart.deltaBasis ? { basis: chart.deltaBasis } : {}),
      ...(chart.deltaSession ? { session: chart.deltaSession } : {}),
      ...(chart.deltaPeriod ? { period: chart.deltaPeriod } : {}),
      ...(entry.asset.currency.trim() ? { currency: entry.asset.currency.trim() } : {})
    }
  }
  return fallback
}
