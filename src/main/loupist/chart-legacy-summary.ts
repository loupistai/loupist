import type { ChartSummary } from '../../shared/chart'
import { view } from './chart-commands'
import type { StoredChart } from './chart-drawings'
import { refreshFeedQuote } from './chart-feed'
import { chartSummary } from './chart-summary'

export function upgradeLegacyTail<T extends { summary?: ChartSummary; feed?: StoredChart['feed'] }>(
  stored: StoredChart,
  tail: T
): { summary: ChartSummary; tail: T } {
  if (stored.feed?.quote) {
    stored.feed = { ...stored.feed, quote: refreshFeedQuote(stored, stored.feed.quote) }
  }
  const summary = chartSummary(view(stored, stored.tf), tail.summary?.selectionId)
  return {
    summary,
    tail: { ...tail, summary, ...(tail.feed && stored.feed ? { feed: stored.feed } : {}) }
  }
}
