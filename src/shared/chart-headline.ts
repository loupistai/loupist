import { cachedAggregate } from './chart-aggregate'
import {
  DAY_MS,
  aggregationTimezone,
  bucket,
  isIntraday,
  normalizeSessionTimezone,
  pickFreshestIntradayBars,
  resolveChartSeries,
  type SeriesCollection
} from './chart-series-resolve'
import {
  intervals,
  type ChartBar,
  type Timeframe,
  type quoteBases,
  type quoteSessions
} from './rpc-contract/chart-params'

export type QuoteBasis = (typeof quoteBases)[number]
export type QuoteSession = (typeof quoteSessions)[number]
export type ChartQuoteRef = {
  referenceClose?: number
  changePercent?: number
  basis?: QuoteBasis
  session?: QuoteSession
  referenceAtMs?: number
}
export type HeadlineQuote = {
  price: number
  observedMs: number
  delta?: number
  changePercent?: number
  referenceClose?: number
  basis?: QuoteBasis
  session?: QuoteSession
  derived?: boolean
  period?: Timeframe
}

export function priceChangePercent(close: number, previous?: number | null) {
  if (!previous) {
    return undefined
  }
  const change = ((close - previous) / Math.abs(previous)) * 100
  return Number.isFinite(change) ? change : undefined
}

export type HeadlineInput = SeriesCollection & {
  quoteRef?: ChartQuoteRef
  feed?: {
    reconnecting: boolean
    recovering?: boolean
    quote?: { price: number; observedMs: number }
  }
}

function findLatestBar(
  stored: SeriesCollection
): { bar: ChartBar; resolution: Timeframe; day: number } | undefined {
  let best: { bar: ChartBar; resolution: Timeframe; day: number; index: number } | undefined
  const consider = (resolution: Timeframe, bars: ChartBar[]) => {
    const bar = bars.at(-1)
    if (!bar) {
      return
    }
    const day = bucket(bar.timestamp, '1D', aggregationTimezone(resolution, stored.sessionTimezone))
    const index = intervals.indexOf(resolution)
    if (!best) {
      best = { bar, resolution, day, index }
      return
    }
    if (day !== best.day) {
      if (day > best.day) {
        best = { bar, resolution, day, index }
      }
      return
    }
    const curIntraday = isIntraday(resolution)
    const bestIntraday = isIntraday(best.resolution)
    if (curIntraday !== bestIntraday) {
      if (curIntraday) {
        best = { bar, resolution, day, index }
      }
      return
    }
    if (
      bar.timestamp > best.bar.timestamp ||
      (bar.timestamp === best.bar.timestamp && index < best.index)
    ) {
      best = { bar, resolution, day, index }
    }
  }
  consider(stored.resolution, stored.bars)
  if (stored.series) {
    for (const r of intervals) {
      if (r !== stored.resolution && stored.series[r]) {
        consider(r, stored.series[r]!.bars)
      }
    }
  }
  return best
}

function quoteRefIsStale(
  quoteRef: ChartQuoteRef,
  stitchedDaily: ChartBar[] | undefined,
  tz: string | undefined
): boolean {
  if (quoteRef.referenceAtMs === undefined || !stitchedDaily || stitchedDaily.length < 2) {
    return false
  }
  const refDay =
    quoteRef.referenceAtMs % DAY_MS === 0
      ? quoteRef.referenceAtMs
      : bucket(quoteRef.referenceAtMs, '1D', tz)
  return refDay < stitchedDaily.at(-2)!.timestamp
}

function validReferenceClose(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value !== 0
}

export function resolveHeadlineQuote(
  stored: HeadlineInput,
  price: number,
  observedMs: number
): HeadlineQuote {
  const tz = normalizeSessionTimezone(stored.sessionTimezone)
  const hasNativeDaily = stored.resolution === '1D' || Boolean(stored.series?.['1D']?.bars.length)
  const stitchedDaily = hasNativeDaily ? resolveChartSeries(stored, '1D').bars : undefined
  const intraday = !hasNativeDaily ? pickFreshestIntradayBars(stored) : undefined
  const derivedDaily = intraday ? cachedAggregate(intraday, '1D', tz) : undefined
  const dailyForValidity = stitchedDaily ?? derivedDaily

  // Tier 1: producer-supplied quote reference
  const { quoteRef } = stored
  if (
    quoteRef &&
    (validReferenceClose(quoteRef.referenceClose) ||
      (quoteRef.changePercent !== undefined && Number.isFinite(quoteRef.changePercent))) &&
    !quoteRefIsStale(quoteRef, dailyForValidity, tz)
  ) {
    const ref = validReferenceClose(quoteRef.referenceClose) ? quoteRef.referenceClose : undefined
    return {
      price,
      observedMs,
      referenceClose: ref,
      delta: ref !== undefined ? price - ref : undefined,
      changePercent: ref !== undefined ? priceChangePercent(price, ref) : quoteRef.changePercent,
      basis: quoteRef.basis ?? 'prev_close',
      session: quoteRef.session,
      derived: false
    }
  }

  // Tier 2: native 1D history (including stitched live intraday tail)
  if (stitchedDaily && stitchedDaily.length >= 2) {
    const ref = stitchedDaily.at(-2)!.close
    return {
      price,
      observedMs,
      referenceClose: ref,
      delta: price - ref,
      changePercent: priceChangePercent(price, ref),
      basis: 'prior_day',
      derived: false
    }
  }

  // Tier 3: intraday-only multi-day fallback
  if (derivedDaily && derivedDaily.length >= 2) {
    const ref = derivedDaily.at(-2)!.close
    return {
      price,
      observedMs,
      referenceClose: ref,
      delta: price - ref,
      changePercent: priceChangePercent(price, ref),
      basis: tz ? 'prior_day' : 'utc_day',
      derived: true
    }
  }

  // Tier 4: coarse-only 1W / 1M native history
  if (!hasNativeDaily && !intraday) {
    const coarseRes: Timeframe | undefined =
      stored.resolution === '1W' || stored.series?.['1W']?.bars.length
        ? '1W'
        : stored.resolution === '1M' || stored.series?.['1M']?.bars.length
          ? '1M'
          : undefined
    const coarseBars = coarseRes
      ? coarseRes === stored.resolution
        ? stored.bars
        : stored.series?.[coarseRes]?.bars
      : undefined
    if (coarseRes && coarseBars && coarseBars.length >= 2) {
      const ref = coarseBars.at(-2)!.close
      return {
        price,
        observedMs,
        referenceClose: ref,
        delta: price - ref,
        changePercent: priceChangePercent(price, ref),
        basis: 'period',
        period: coarseRes,
        derived: false
      }
    }
  }

  // Tier 5: single-day intraday or single-bar chart without referenceClose
  return { price, observedMs }
}

export function resolveChartHeadline(stored: HeadlineInput): HeadlineQuote | undefined {
  const tz = normalizeSessionTimezone(stored.sessionTimezone)
  const latestBar = findLatestBar(stored)
  const activeFeed =
    stored.feed && !stored.feed.reconnecting && !stored.feed.recovering
      ? stored.feed.quote
      : undefined
  let price: number | undefined
  let observedMs: number | undefined
  if (activeFeed) {
    const feedDay =
      !isIntraday(stored.resolution) && activeFeed.observedMs % DAY_MS === 0
        ? activeFeed.observedMs
        : bucket(activeFeed.observedMs, '1D', tz)
    const useFeed =
      !latestBar ||
      (feedDay >= latestBar.day &&
        (!isIntraday(latestBar.resolution) ||
          feedDay > latestBar.day ||
          activeFeed.observedMs >= latestBar.bar.timestamp))
    if (useFeed) {
      price = activeFeed.price
      observedMs = activeFeed.observedMs
    }
  }
  if (price === undefined && latestBar) {
    price = latestBar.bar.close
    observedMs = latestBar.bar.timestamp
  }
  if (price === undefined || observedMs === undefined) {
    return undefined
  }
  return resolveHeadlineQuote(stored, price, observedMs)
}
