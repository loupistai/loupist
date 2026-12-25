import { isListingId, watchChartId } from '../../shared/watch-listing'
import type { ChartState } from '../../shared/chart'
import { replaySource } from '../../shared/chart-sample'
import type { WatchEntry, WatchQuote } from '../../shared/desktop-assets'
import type { PortfolioReceipt } from '../../shared/loupist/portfolio'
import type { PortfolioRequest } from '../../shared/rpc-contract/loupist-params'

type TimedQuote = { quote: WatchQuote; expires: number }
type HoldingQuote = TimedQuote & { listing: string; market?: string; unit: string }

function symbol(value: string) {
  return value.trim().toUpperCase()
}

function listing(entry: WatchEntry) {
  const { asset } = entry
  const market = symbol(asset.market || asset.candidate?.exchCode || '')
  const currency = asset.currency.trim()
  return {
    entry,
    chartId: watchChartId(entry),
    ticker: symbol(asset.candidate?.ticker || asset.ticker || asset.name),
    market,
    currency,
    specificity: Number(!!market) + Number(!!currency)
  }
}
type Listing = ReturnType<typeof listing>

function canUseTicker(row: Listing, peers: Listing[]) {
  // An overlapping watch must be strictly less specific. Resolve this before consuming any prices.
  return peers.every(
    (peer) =>
      peer === row ||
      (row.market && peer.market && row.market !== peer.market) ||
      (row.currency && peer.currency && row.currency !== peer.currency) ||
      row.specificity > peer.specificity
  )
}

function resolvePrice(
  { market, currency }: Listing,
  chart: WatchQuote | undefined,
  holdings: HoldingQuote[] | undefined
): WatchQuote | undefined {
  // A chart is bound to this listing. A holding must supply its own venue and denomination.
  let latest = chart && currency ? { ...chart, currency } : chart
  let bestPortfolio: WatchQuote | undefined
  let portfolioConflict = false
  let first: HoldingQuote | undefined
  let conflict = false
  for (const point of holdings ?? []) {
    const { quote } = point
    if ((market && point.market !== market) || (currency && quote.currency !== currency)) {
      continue
    }
    first ??= point
    if (
      first.unit !== point.unit ||
      first.market !== point.market ||
      first.quote.currency !== quote.currency
    ) {
      return
    }
    if (!bestPortfolio || quote.observedMs > bestPortfolio.observedMs) {
      bestPortfolio = quote
      portfolioConflict = false
    } else if (quote.observedMs === bestPortfolio.observedMs) {
      if (quote.price !== bestPortfolio.price) {
        portfolioConflict = true
      } else if (bestPortfolio.changePercent !== quote.changePercent) {
        bestPortfolio = { ...bestPortfolio, changePercent: undefined }
      }
    }
    if (!latest || quote.observedMs > latest.observedMs) {
      latest = quote
      conflict = false
    } else if (quote.observedMs === latest.observedMs) {
      if (quote.price !== latest.price) {
        conflict = true
      } else if (latest.source === 'portfolio' && latest.changePercent !== quote.changePercent) {
        latest = { ...latest, changePercent: undefined }
      }
    }
  }
  if (conflict) {
    return
  }
  if (
    latest?.source === 'chart' &&
    latest.changePercent === undefined &&
    !portfolioConflict &&
    bestPortfolio?.changePercent !== undefined
  ) {
    return {
      ...latest,
      changePercent: bestPortfolio.changePercent,
      ...(bestPortfolio.basis ? { basis: bestPortfolio.basis } : {}),
      ...(bestPortfolio.session ? { session: bestPortfolio.session } : {})
    }
  }
  return latest
}

export class LiveQuotes {
  private charts = new Map<string, TimedQuote>()
  private books = new Map<string, Map<string, HoldingQuote>>()
  private timer?: NodeJS.Timeout
  private notification?: NodeJS.Timeout
  private version = 0

  constructor(private readonly changed: () => void) {}

  clear() {
    clearTimeout(this.notification)
    this.notification = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    this.charts.clear()
    this.books.clear()
    this.version++
  }

  private publish() {
    this.version++
    const now = Date.now()
    let next = Infinity
    const prune = (points: Map<string, TimedQuote>) => {
      for (const [id, point] of points) {
        if (point.expires <= now) {
          points.delete(id)
        } else {
          next = Math.min(next, point.expires)
        }
      }
    }
    prune(this.charts)
    for (const [id, points] of this.books) {
      prune(points)
      if (!points.size) {
        this.books.delete(id)
      }
    }
    clearTimeout(this.timer)
    if (Number.isFinite(next)) {
      this.timer = setTimeout(() => this.publish(), next - now)
      this.timer.unref()
    }
    this.notification ??= setTimeout(() => {
      this.notification = undefined
      this.changed()
    }, 60).unref()
  }

  chart(scope: string, state: Pick<ChartState, 'objectRef' | 'feed' | 'sample' | 'source'>) {
    const id = JSON.stringify([scope, state.objectRef.id])
    const feed = state.feed
    if (
      !feed?.quote ||
      feed.synthetic ||
      feed.reconnecting ||
      feed.recovering ||
      state.sample ||
      state.source === replaySource
    ) {
      if (this.charts.delete(id)) {
        this.publish()
      }
      return
    }
    this.charts.set(id, {
      quote: {
        source: 'chart',
        price: feed.quote.price,
        observedMs: feed.quote.observedMs,
        ...(feed.quote.changePercent !== undefined
          ? { changePercent: feed.quote.changePercent }
          : {}),
        ...(feed.quote.basis ? { basis: feed.quote.basis } : {}),
        ...(feed.quote.session ? { session: feed.quote.session } : {})
      },
      expires: (feed.pricedAt ?? feed.received) + 30000
    })
    this.publish()
  }

  portfolio(request: PortfolioRequest, receipt: PortfolioReceipt) {
    if (receipt.status !== 'committed' && receipt.status !== 'resnapshot_required') {
      return
    }
    const book = receipt.objectRef
    if (request.action !== 'stream' || receipt.status !== 'committed' || receipt.mode !== 'live') {
      if (request.action !== 'rename' && this.books.delete(book)) {
        this.publish()
      }
      return
    }
    const { frame } = request
    const rows = this.books.get(book) ?? new Map<string, HoldingQuote>()
    if (frame.kind === 'snapshot') {
      rows.clear()
    } else {
      for (const id of frame.removed) {
        rows.delete(id)
      }
    }
    const expires = Date.now() + 30000
    for (const row of frame.kind === 'snapshot' ? frame.holdings : frame.upserts) {
      rows.delete(row.positionId)
      if (row.quote && !row.isCash) {
        const listing = symbol(row.assetId || row.name)
        if (!row.assetId && isListingId(listing)) {
          continue
        }
        rows.set(row.positionId, {
          listing,
          unit: row.unit,
          market: row.market ? symbol(row.market) : undefined,
          expires,
          quote: {
            source: 'portfolio',
            price: row.quote.price,
            changePercent: row.quote.changePercent,
            observedMs: Math.trunc((row.quote.observedUs ?? frame.observedUs) / 1000),
            currency: row.currency ?? undefined
          }
        })
      }
    }
    this.books.set(book, rows)
    this.publish()
  }

  snapshot(scope: string, entries: WatchEntry[]) {
    const now = Date.now()
    const listings = entries.map(listing)
    const byName = Map.groupBy(listings, (row) => row.ticker)
    const holdings = new Map<string, HoldingQuote[]>()
    for (const rows of this.books.values()) {
      for (const point of rows.values()) {
        if (point.expires <= now) {
          continue
        }
        const points = holdings.get(point.listing) ?? []
        points.push(point)
        holdings.set(point.listing, points)
      }
    }
    const quotes: Record<string, WatchQuote> = {}
    for (const row of listings) {
      const { entry, chartId, ticker } = row
      if (entry.status === 'missing' || entry.status === 'changed') {
        continue
      }
      const peers = byName.get(ticker)!
      const identified = isListingId(chartId)
      const point =
        identified || peers.length === 1
          ? this.charts.get(JSON.stringify([scope, chartId]))
          : undefined
      const chart = point && point.expires > now ? point.quote : undefined
      let prices = identified ? holdings.get(symbol(chartId)) : undefined
      if (!prices && !chart && !isListingId(ticker) && canUseTicker(row, peers)) {
        prices = holdings.get(ticker)
      }
      const quote = resolvePrice(row, chart, prices)
      if (quote) {
        quotes[entry.id] = quote
      }
    }
    return { version: this.version, quotes }
  }
}
