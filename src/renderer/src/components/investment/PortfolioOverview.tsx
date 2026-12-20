import { memo } from 'react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Book } from '../../../../shared/loupist/portfolio'
import { Badge } from '../ui/badge'
import { formatPortfolioTotals } from './portfolio-review'

function PortfolioMetric({
  label,
  amounts,
  compact = false
}: {
  label: string
  amounts: Parameters<typeof formatPortfolioTotals>[0]
  compact?: boolean
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { totals, covered, count } = formatPortfolioTotals(amounts, locale)
  return (
    <div
      className={cn('min-w-0', !compact && 'rounded-lg border border-border bg-card px-3.5 py-2.5')}
    >
      <p className="text-2xs text-muted-foreground">{label}</p>
      <div
        className={cn(
          'mt-0.5 font-mono tabular-nums text-foreground wrap-anywhere',
          compact ? 'text-xs' : 'text-sm font-semibold'
        )}
      >
        {totals.length === 0 ? '—' : totals.map(({ id, text }) => <p key={id}>{text}</p>)}
      </div>
      {covered < count && (
        <p
          className={cn(
            'mt-0.5 text-2xs',
            covered ? 'text-status-warning-text' : 'text-muted-foreground'
          )}
        >
          {covered
            ? t(
                'investment.portfolioView.partialCoverage',
                'Includes {{covered}} of {{total}} positions',
                { covered, total: count }
              )
            : t('investment.portfolioView.notReported', 'Not reported')}
        </p>
      )}
    </div>
  )
}

function BookCard({ book, onSelectBook }: { book: Book; onSelectBook: (bookId: string) => void }) {
  const t = useTranslate()
  const positions = book.positions
  return (
    <button
      type="button"
      data-portfolio-summary-card={book.book}
      onClick={() => onSelectBook(book.book)}
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3.5 text-left transition-colors hover:border-ring/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground wrap-anywhere">{book.name}</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={book.mode === 'paper' ? 'secondary' : 'outline'}>
            {book.mode === 'paper'
              ? t('investment.programs.paper', 'Paper')
              : t('investment.chart.status.live', 'Live')}
          </Badge>
          <Badge variant="outline">
            {t('investment.portfolioView.version', 'Version {{revision}}', {
              revision: book.revision
            })}
          </Badge>
        </div>
      </div>
      <div className="flex w-full flex-wrap items-center justify-between gap-1.5 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {positions.length === 1
            ? t('investment.portfolioView.singlePosition', '1 position')
            : t('investment.portfolioView.positionCount', '{{count}} positions', {
                count: positions.length
              })}
        </span>
        {book.stale && (
          <Badge variant="warning">
            {t('investment.data.stale', 'Full holdings update needed')}
          </Badge>
        )}
      </div>
      {positions.length > 0 && (
        <div className="grid w-full gap-2 @md:grid-cols-2">
          <PortfolioMetric
            compact
            label={t('investment.portfolioView.valuation', 'Valuation')}
            amounts={positions.map((row) => row.valuation)}
          />
          <PortfolioMetric
            compact
            label={t('investment.portfolioView.kpi.unrealizedPnl', 'Unrealized P&L')}
            amounts={positions.map((row) => row.unrealizedPnl)}
          />
        </div>
      )}
    </button>
  )
}

export const PortfolioOverview = memo(function PortfolioOverview({
  books,
  pendingCount,
  onSelectBook
}: {
  books: readonly Book[]
  pendingCount: number
  onSelectBook: (bookId: string) => void
}) {
  const t = useTranslate()
  const positions = books.flatMap((book) => book.positions)
  const cash = positions
    .filter((row) => row.isCash)
    .map(({ quantity, unit, currency }) => ({ amount: quantity, unit, currency }))
  const outdated = books.some((book) => book.stale && book.positions.length > 0)
  return (
    <div data-portfolio-overview="true" className="space-y-3">
      {outdated && (
        <p className="text-xs text-status-warning-text" role="status">
          {t(
            'investment.portfolioView.staleTotals',
            'Totals include outdated holdings. Update all holdings in each flagged portfolio.'
          )}
        </p>
      )}
      <div className="grid grid-cols-1 gap-2.5 @lg:grid-cols-3">
        <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
          <p className="text-2xs text-muted-foreground">
            {t('investment.portfolioView.kpi.booksAndPositions', 'Portfolios · Positions')}
          </p>
          <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-foreground">
            {books.length} · {positions.length}
          </p>
          {pendingCount > 0 && (
            <p className="mt-0.5 text-2xs text-status-warning-text">
              {t('investment.portfolioView.kpi.pendingChanges', '{{count}} pending review', {
                count: pendingCount
              })}
            </p>
          )}
          {cash.length > 0 && (
            <div className="mt-2">
              <PortfolioMetric
                compact
                label={t('investment.portfolioView.kpi.cash', 'Cash')}
                amounts={cash}
              />
            </div>
          )}
        </div>
        <PortfolioMetric
          label={t('investment.portfolioView.kpi.valuation', 'Total valuation')}
          amounts={positions.map((row) => row.valuation)}
        />
        <PortfolioMetric
          label={t('investment.portfolioView.kpi.unrealizedPnl', 'Unrealized P&L')}
          amounts={positions.map((row) => row.unrealizedPnl)}
        />
      </div>
      <div className="grid grid-cols-1 gap-2.5 @2xl:grid-cols-2">
        {books.map((book) => (
          <BookCard key={book.book} book={book} onSelectBook={onSelectBook} />
        ))}
      </div>
    </div>
  )
})
