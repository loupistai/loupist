import { memo, useMemo } from 'react'
import { useShallow } from '@/store/shallow'
import type { WatchQuote } from '../../../../shared/desktop-assets'
import { useInvestmentVisible } from './investment-visibility'
import type { WatchState } from './watch-session'
import { isListingId, watchChartId } from '../../../../shared/watch-listing'
import type { Position } from '../../../../shared/rpc-contract/loupist-params'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { Badge } from '../ui/badge'
import type { InvestmentScope } from './investment-state'
import { useProjectWatchSelection } from './use-project-watch'
import {
  computePositionReturnPct,
  decimalSign,
  formatExactQuantity,
  formatPortfolioAmount,
  formatPositionMeta,
  portfolioUnit,
  type DecimalSign
} from './portfolio-review'
import { formatWatchQuote, watchDeltaToneClass } from './watch-quote-format'

export function pnlToneClass(sign: DecimalSign): string {
  if (sign === 'positive') {
    return 'text-status-success'
  }
  if (sign === 'negative') {
    return 'text-destructive'
  }
  return 'text-muted-foreground'
}

function PositionValue({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <td className="flex min-w-0 items-baseline justify-between gap-2 py-0.5 text-right @2xl:table-cell @2xl:py-2.5 @2xl:pl-3 @2xl:pr-2 @2xl:first:pl-0">
      <span className="text-left text-2xs text-muted-foreground @2xl:hidden">{label}</span>
      <span className="min-w-0 font-mono text-xs tabular-nums wrap-anywhere">
        {children ?? '—'}
      </span>
    </td>
  )
}

export function PortfolioPositionsTable({
  positions,
  singleCurrencyWeights,
  scope,
  live
}: {
  positions: Position[]
  singleCurrencyWeights: Map<string, number> | null
  scope: InvestmentScope
  live: boolean
}): React.JSX.Element {
  const visible = useInvestmentVisible()
  const ordered = useMemo(
    () => [...positions].sort((a, b) => Number(a.isCash) - Number(b.isCash)),
    [positions]
  )
  const needsQuote =
    live &&
    ordered.some((row) => !row.isCash && !row.quote && row.assetId && isListingId(row.assetId))
  const quotes = useProjectWatchSelection(
    scope,
    visible && needsQuote,
    useShallow((watch: WatchState | null) => chartQuotes(watch, ordered))
  )
  const t = useTranslate()
  const hasPrice = ordered.some((row, index) => row.quote || quotes[index])
  const weighted = !!singleCurrencyWeights
  const labels = useMemo(
    () => positionLabels(t, positions, hasPrice, weighted),
    [t, positions, hasPrice, weighted]
  )
  return (
    <div className="scrollbar-sleek -mx-4 overflow-x-auto px-4 @2xl:mx-0 @2xl:px-0">
      <table className="block w-full text-left @2xl:table">
        <thead className="hidden border-y border-border bg-muted/30 text-right text-2xs uppercase tracking-wider text-muted-foreground @2xl:table-header-group">
          <tr>
            <th scope="col" className="py-2 pl-2 text-left font-medium">
              {t('investment.portfolioView.position', 'Position')}
            </th>
            {Object.entries(labels).map(
              ([key, label]) =>
                label && (
                  <th key={key} scope="col" className="py-2 pl-3 pr-2 font-medium last:pr-2">
                    {label}
                  </th>
                )
            )}
          </tr>
        </thead>
        <tbody className="block divide-y divide-border/70 @2xl:table-row-group">
          {ordered.map((row, index) => (
            <PositionRow
              key={row.positionId}
              row={row}
              labels={labels}
              chartQuote={quotes[index]}
              weight={singleCurrencyWeights?.get(row.positionId)}
            />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function chartQuotes(watch: WatchState | null, positions: Position[]) {
  if (!watch || typeof watch !== 'object') {
    return []
  }
  const entries = watch.entries
  const charts = new Map(entries.map((entry) => [watchChartId(entry), entry]))
  return positions.map((row) => {
    if (row.isCash || row.quote || !row.assetId || !isListingId(row.assetId)) {
      return
    }
    const entry = charts.get(row.assetId)
    const market = entry?.asset.market || entry?.asset.candidate?.exchCode
    const quote = entry?.quote
    if (
      entry &&
      quote?.source === 'chart' &&
      entry.status !== 'changed' &&
      entry.status !== 'missing' &&
      row.currency &&
      quote.currency === row.currency &&
      market &&
      row.market &&
      market.toUpperCase() === row.market.toUpperCase()
    ) {
      return quote
    }
    return undefined
  })
}

function positionLabels(
  t: ReturnType<typeof useTranslate>,
  positions: Position[],
  hasPrice: boolean,
  weighted: boolean
) {
  return {
    quantity: t('investment.portfolioView.quantity', 'Quantity'),
    price: hasPrice && t('investment.portfolioView.price', 'Price'),
    costBasis:
      positions.some((row) => row.costBasis) &&
      t('investment.portfolioView.costBasis', 'Cost basis'),
    valuation:
      positions.some((row) => row.valuation) &&
      t('investment.portfolioView.valuation', 'Valuation'),
    pnl:
      positions.some((row) => row.unrealizedPnl) &&
      t('investment.portfolioView.kpi.unrealizedPnl', 'Unrealized P&L'),
    weight: weighted ? t('investment.portfolioView.weight', 'Weight') : undefined
  }
}

const PositionRow = memo(function PositionRow({
  row,
  labels,
  chartQuote,
  weight
}: {
  row: Position
  labels: ReturnType<typeof positionLabels>
  chartQuote?: WatchQuote
  weight?: number
}) {
  const locale = useIntlLocale()
  const t = useTranslate()
  const quote = formatWatchQuote(
    row.quote
      ? {
          price: row.quote.price,
          changePercent: row.quote.changePercent,
          currency: row.currency ?? undefined
        }
      : chartQuote,
    locale
  )
  const pnl = row.unrealizedPnl
  const pnlSign = pnl ? decimalSign([pnl.amount.value]) : 'flat'
  const returnPct = computePositionReturnPct(row, locale)
  const metaText = formatPositionMeta(row)

  return (
    <tr className="block py-2.5 transition-colors hover:bg-accent/35 @2xl:table-row @2xl:py-0">
      <th
        scope="row"
        className="block pb-1 text-left font-medium wrap-anywhere @2xl:table-cell @2xl:py-2.5 @2xl:pl-2"
      >
        <div className="flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium text-foreground">{row.name}</span>
            {row.isCash && (
              <Badge variant="compactMuted">
                {t('investment.portfolioView.cashBadge', 'Cash')}
              </Badge>
            )}
          </div>
          {metaText ? (
            <span className="font-mono text-2xs font-normal text-muted-foreground">{metaText}</span>
          ) : null}
        </div>
      </th>
      <PositionValue label={labels.quantity}>
        {formatExactQuantity(row.quantity.value, locale)} {portfolioUnit(row)}
      </PositionValue>
      {labels.price && (
        <PositionValue label={labels.price}>
          {quote ? (
            <div className="flex flex-col items-end gap-0.5">
              <span>{quote.priceText}</span>
              {quote.deltaText && (
                <span className={cn('text-2xs', watchDeltaToneClass(quote.direction))}>
                  {quote.deltaText}
                </span>
              )}
              {chartQuote && (
                <span className="font-sans text-3xs text-muted-foreground">
                  {t('investment.ledger.priceFromChart', 'Chart · {{time}}', {
                    time: new Date(chartQuote.observedMs).toLocaleTimeString(locale)
                  })}
                </span>
              )}
            </div>
          ) : (
            '—'
          )}
        </PositionValue>
      )}
      {labels.costBasis && (
        <PositionValue label={labels.costBasis}>
          <span className="text-muted-foreground">
            {row.costBasis ? formatPortfolioAmount(row.costBasis, locale) : '—'}
          </span>
        </PositionValue>
      )}
      {labels.valuation && (
        <PositionValue label={labels.valuation}>
          <span className="font-medium text-foreground">
            {row.valuation ? formatPortfolioAmount(row.valuation, locale) : '—'}
          </span>
        </PositionValue>
      )}
      {labels.pnl && (
        <PositionValue label={labels.pnl}>
          {pnl ? (
            <div className="flex flex-col items-end gap-0.5">
              <span className={cn('font-medium', pnlToneClass(pnlSign))}>
                {formatPortfolioAmount(pnl, locale, { signed: true })}
              </span>
              {returnPct ? (
                <span className={cn('text-2xs', pnlToneClass(returnPct.sign))}>
                  {returnPct.text}
                </span>
              ) : null}
            </div>
          ) : (
            '—'
          )}
        </PositionValue>
      )}
      {labels.weight && (
        <PositionValue label={labels.weight}>
          {weight !== undefined ? (
            <span className="text-muted-foreground">{weight.toFixed(1)}%</span>
          ) : (
            '—'
          )}
        </PositionValue>
      )}
    </tr>
  )
})
