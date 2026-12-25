import { memo } from 'react'
import { ChevronRight } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Book } from '../../../../shared/loupist/portfolio'
import { Badge } from '../ui/badge'
import {
  computePortfolioAllocation,
  formatPortfolioTotalsWithTone,
  type DecimalSign
} from './portfolio-review'

function pnlToneClass(sign: DecimalSign): string {
  if (sign === 'positive') {
    return 'text-status-success'
  }
  if (sign === 'negative') {
    return 'text-destructive'
  }
  return 'text-muted-foreground'
}

function PortfolioMetric({
  label,
  amounts,
  compact = false,
  signed = false,
  cashCount = 0,
  emptyLabel
}: {
  label: string
  amounts: Parameters<typeof formatPortfolioTotalsWithTone>[0]
  compact?: boolean
  signed?: boolean
  cashCount?: number
  emptyLabel?: string
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { totals, covered, count } = formatPortfolioTotalsWithTone(amounts, locale)
  const nonCashMissing = signed ? Math.max(0, count - cashCount - covered) : count - covered
  return (
    <div
      className={cn(
        'min-w-0',
        !compact && 'rounded-xl border border-border bg-card px-4 py-3.5 shadow-xs'
      )}
    >
      <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">{label}</p>
      <div
        className={cn(
          'mt-1.5 space-y-0.5 font-mono tabular-nums text-foreground wrap-anywhere',
          compact ? 'text-xs font-medium' : 'text-sm font-semibold'
        )}
      >
        {totals.length === 0 ? (
          <p className="font-sans text-xs font-normal text-muted-foreground">{emptyLabel ?? '—'}</p>
        ) : (
          totals.map(({ id, text, signedText, sign }) => (
            <p key={id} className={signed ? pnlToneClass(sign) : undefined}>
              {signed ? signedText : text}
            </p>
          ))
        )}
      </div>
      {nonCashMissing > 0 && count > 0 ? (
        <p
          className={cn(
            'mt-1 text-2xs',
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
      ) : signed && cashCount > 0 && covered > 0 ? (
        <p className="mt-1 text-2xs text-muted-foreground">
          {t('investment.portfolioView.excludesCash', 'Excludes cash balances')}
        </p>
      ) : null}
    </div>
  )
}

function BookCard({ book, onSelectBook }: { book: Book; onSelectBook: (bookId: string) => void }) {
  const t = useTranslate()
  const positions = book.positions
  const cashCount = positions.filter((row) => row.isCash).length
  const holdingCount = positions.length - cashCount
  const cashAmounts = positions
    .filter((row) => row.isCash)
    .map(({ quantity, unit, currency }) => ({
      amount: quantity,
      unit,
      currency
    }))
  return (
    <button
      type="button"
      data-portfolio-summary-card={book.book}
      onClick={() => onSelectBook(book.book)}
      className="group flex w-full min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 text-left shadow-xs transition-colors hover:border-ring/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 @2xl:flex-row @2xl:items-start @2xl:gap-6"
    >
      <div className="flex w-full min-w-0 items-start justify-between gap-2 @2xl:w-64 @2xl:shrink-0">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground wrap-anywhere">{book.name}</span>
            <Badge variant={book.mode === 'paper' ? 'secondary' : 'outline'} compact>
              {book.mode === 'paper'
                ? t('investment.programs.paper', 'Paper')
                : t('investment.chart.status.live', 'Live')}
            </Badge>
            {book.stale && (
              <Badge variant="warning" compact>
                {t('investment.data.stale', 'Full holdings update needed')}
              </Badge>
            )}
          </div>
          <p className="text-2xs tabular-nums text-muted-foreground">
            {positions.length === 1
              ? t('investment.portfolioView.singlePosition', '1 position')
              : t('investment.portfolioView.positionCount', '{{count}} positions', {
                  count: positions.length
                })}
            {cashCount > 0
              ? ` · ${
                  holdingCount === 1
                    ? t(
                        'investment.portfolioView.singleHoldingAndCashMeta',
                        '1 holding, {{cash}} cash',
                        { cash: cashCount }
                      )
                    : t(
                        'investment.portfolioView.holdingAndCashMeta',
                        '{{holdings}} holdings, {{cash}} cash',
                        { holdings: holdingCount, cash: cashCount }
                      )
                }`
              : ''}
          </p>
        </div>
        <ChevronRight
          className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-hover:translate-x-0.5 group-hover:text-foreground @2xl:hidden"
          aria-hidden
        />
      </div>
      <div className="min-w-0 flex-1 border-t border-border/60 pt-3 @2xl:border-t-0 @2xl:pt-0">
        {positions.length > 0 ? (
          <div className="grid w-full grid-cols-1 gap-3 @md:grid-cols-3">
            <PortfolioMetric
              compact
              label={t('investment.portfolioView.valuation', 'Valuation')}
              amounts={positions.map((row) => row.valuation)}
            />
            <PortfolioMetric
              compact
              signed
              cashCount={cashCount}
              label={t('investment.portfolioView.kpi.unrealizedPnl', 'Unrealized P&L')}
              amounts={positions.map((row) => row.unrealizedPnl)}
            />
            <PortfolioMetric
              compact
              label={t('investment.portfolioView.kpi.cash', 'Cash')}
              amounts={cashAmounts}
              emptyLabel={t('investment.portfolioView.noCashRecorded', 'No cash recorded')}
            />
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('investment.portfolioView.emptyBookHint', 'No positions in this portfolio yet.')}
          </p>
        )}
      </div>
      <ChevronRight
        className="hidden size-4 shrink-0 self-center text-muted-foreground transition-transform motion-reduce:transition-none group-hover:translate-x-0.5 group-hover:text-foreground @2xl:block"
        aria-hidden
      />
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
  const locale = useIntlLocale()
  const positions = books.flatMap((book) => book.positions)
  const cashPositions = positions.filter((row) => row.isCash)
  const cashAmounts = cashPositions.map(({ quantity, unit, currency }) => ({
    amount: quantity,
    unit,
    currency
  }))
  const allocation = computePortfolioAllocation(positions, locale)
  const outdated = books.some((book) => book.stale && book.positions.length > 0)
  return (
    <div data-portfolio-overview="true" className="space-y-4">
      {outdated && (
        <p className="text-xs text-status-warning-text" role="status">
          {t(
            'investment.portfolioView.staleTotals',
            'Totals include outdated holdings. Update all holdings in each flagged portfolio.'
          )}
        </p>
      )}
      <div className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @3xl:grid-cols-4">
        <PortfolioMetric
          label={t('investment.portfolioView.kpi.valuation', 'Total valuation')}
          amounts={positions.map((row) => row.valuation)}
        />
        <PortfolioMetric
          signed
          cashCount={cashPositions.length}
          label={t('investment.portfolioView.kpi.unrealizedPnl', 'Unrealized P&L')}
          amounts={positions.map((row) => row.unrealizedPnl)}
        />
        <PortfolioMetric
          label={t('investment.portfolioView.kpi.cash', 'Cash')}
          amounts={cashAmounts}
          emptyLabel={t('investment.portfolioView.noCashRecorded', 'No cash recorded')}
        />
        <div className="min-w-0 rounded-xl border border-border bg-card px-4 py-3.5 shadow-xs">
          <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            {t('investment.portfolioView.kpi.booksAndPositions', 'Portfolios · Positions')}
          </p>
          <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {books.length} · {positions.length}
          </p>
          <p className="mt-1 text-2xs tabular-nums text-muted-foreground">
            {t('investment.portfolioView.currencyCount', '{{count}} currencies tracked', {
              count: allocation.buckets.length
            })}
          </p>
          {pendingCount > 0 && (
            <p className="mt-1 text-2xs text-status-warning-text">
              {t('investment.portfolioView.kpi.pendingChanges', '{{count}} pending review', {
                count: pendingCount
              })}
            </p>
          )}
        </div>
      </div>

      {allocation.buckets.length > 0 && (
        <section className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('investment.portfolioView.allocationByCurrency', 'Allocation by currency')}
            </h2>
            <span className="text-2xs text-muted-foreground">
              {t(
                'investment.portfolioView.noFxConversion',
                'Exact native totals — currencies are never combined'
              )}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
            {allocation.buckets.map((bucket) => (
              <div
                key={bucket.id}
                className="space-y-1.5 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {bucket.currencyLabel}
                  </span>
                  <span className="font-mono text-xs font-medium tabular-nums text-foreground">
                    {bucket.totalText}
                  </span>
                </div>
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full bg-foreground/75"
                    style={{ width: `${bucket.investedPct}%` }}
                  />
                  {bucket.cashPct > 0 ? (
                    <div
                      className="h-full bg-foreground/25"
                      style={{ width: `${bucket.cashPct}%` }}
                    />
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-2xs tabular-nums text-muted-foreground">
                  <span>
                    {t('investment.portfolioView.investedLabel', 'Invested')} {bucket.investedPct}%
                  </span>
                  <span>
                    {t('investment.portfolioView.kpi.cash', 'Cash')} {bucket.cashPct}%
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t('investment.portfolioView.switcherLabel', 'Portfolios')}
          </h2>
          <span className="font-mono text-2xs tabular-nums text-muted-foreground">
            {books.length}
          </span>
        </div>
        <div className="flex flex-col gap-3">
          {books.map((book) => (
            <BookCard key={book.book} book={book} onSelectBook={onSelectBook} />
          ))}
        </div>
      </section>
    </div>
  )
})
