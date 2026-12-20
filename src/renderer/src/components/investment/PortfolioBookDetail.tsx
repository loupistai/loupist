import { isListingId, watchChartId } from '../../../../shared/watch-listing'
import type { InvestmentScope } from './investment-state'
import { useProjectWatch } from './use-project-watch'
import { useState } from 'react'
import { History, Pencil, Trash2 } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Book, BookInfo, PortfolioCommit } from '../../../../shared/loupist/portfolio'
import type { Position } from '../../../../shared/rpc-contract/loupist-params'
import { BotRuleButton } from './BotRuleButton'
import { LinkedPrograms } from './programs/LinkedPrograms'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { formatPortfolioAmount, portfolioUnit } from './portfolio-review'
import { DeletePortfolioDialog, RenamePortfolioDialog } from './PortfolioBookDialogs'
import { PortfolioHistoryList } from './PortfolioHistoryList'
import { formatWatchQuote, watchDeltaToneClass } from './watch-quote-format'

function PositionValue({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <td className="flex min-w-0 items-baseline justify-between gap-2 py-0.5 text-right @2xl:table-cell @2xl:py-2 @2xl:pl-3">
      <span className="text-left text-2xs text-muted-foreground @2xl:hidden">{label}</span>
      <span className="min-w-0 font-mono tabular-nums wrap-anywhere">{children ?? '—'}</span>
    </td>
  )
}

function Positions({
  positions,
  scope,
  live
}: {
  positions: Position[]
  scope: InvestmentScope
  live: boolean
}) {
  const watch = useProjectWatch(scope)
  const entries = watch && typeof watch === 'object' ? watch.entries : []
  const charts = new Map(entries.map((entry) => [watchChartId(entry), entry]))
  const fromChart = (row: Position) => {
    if (!live || row.isCash || row.quote || !row.assetId || !isListingId(row.assetId)) {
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
  }
  const t = useTranslate()
  const locale = useIntlLocale()
  const labels = {
    quantity: t('investment.portfolioView.quantity', 'Quantity'),
    price:
      positions.some((row) => row.quote || fromChart(row)) &&
      t('investment.portfolioView.price', 'Price'),
    valuation:
      positions.some((row) => row.valuation) &&
      t('investment.portfolioView.valuation', 'Valuation'),
    pnl:
      positions.some((row) => row.unrealizedPnl) &&
      t('investment.portfolioView.kpi.unrealizedPnl', 'Unrealized P&L')
  }
  return (
    <table className="block w-full table-fixed text-left @2xl:table">
      <thead className="hidden text-right text-2xs text-muted-foreground @2xl:table-header-group">
        <tr>
          <th scope="col" className="pb-1 text-left font-normal">
            {t('investment.portfolioView.position', 'Position')}
          </th>
          {Object.entries(labels).map(
            ([key, label]) =>
              label && (
                <th key={key} scope="col" className="pb-1 pl-3 font-normal">
                  {label}
                </th>
              )
          )}
        </tr>
      </thead>
      <tbody className="block divide-y divide-border @2xl:table-row-group">
        {positions.map((row) => {
          const chartQuote = fromChart(row)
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
          const pnlValue = pnl?.amount.value
          const pnlTone =
            !pnlValue || /^-?0+(?:\.0+)?$/.test(pnlValue)
              ? 'text-muted-foreground'
              : pnlValue.startsWith('-')
                ? 'text-destructive'
                : 'text-status-success'
          const metaText = [
            row.market,
            row.positionId.toLowerCase() !== row.name.toLowerCase() &&
              !(row.isCash && row.positionId.toUpperCase() === row.currency) &&
              row.positionId
          ]
            .filter(Boolean)
            .join(' · ')

          return (
            <tr key={row.positionId} className="block py-2 @2xl:table-row @2xl:py-0">
              <th
                scope="row"
                className="block pb-1 text-left font-medium wrap-anywhere @2xl:table-cell @2xl:py-2"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>{row.name}</span>
                  {row.isCash && (
                    <Badge variant="outline">
                      {t('investment.portfolioView.cashBadge', 'Cash')}
                    </Badge>
                  )}
                  {metaText && (
                    <span className="font-mono text-2xs font-normal text-muted-foreground">
                      {metaText}
                    </span>
                  )}
                </div>
              </th>
              <PositionValue label={labels.quantity}>
                {row.quantity.value} {portfolioUnit(row)}
              </PositionValue>
              {labels.price && (
                <PositionValue label={labels.price}>
                  {quote && (
                    <>
                      {quote.priceText}
                      {chartQuote && (
                        <span className="ml-1 font-sans text-2xs text-muted-foreground">
                          {t('investment.ledger.priceFromChart', 'Chart · {{time}}', {
                            time: new Date(chartQuote.observedMs).toLocaleTimeString(locale)
                          })}
                        </span>
                      )}
                      {quote.deltaText && (
                        <span className={cn('ml-1.5', watchDeltaToneClass(quote.direction))}>
                          {quote.deltaText}
                        </span>
                      )}
                    </>
                  )}
                </PositionValue>
              )}
              {labels.valuation && (
                <PositionValue label={labels.valuation}>
                  {row.valuation && formatPortfolioAmount(row.valuation, locale)}
                </PositionValue>
              )}
              {labels.pnl && (
                <PositionValue label={labels.pnl}>
                  {pnl && <span className={pnlTone}>{formatPortfolioAmount(pnl, locale)}</span>}
                </PositionValue>
              )}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

export function PortfolioBookDetail({
  scope,
  book,
  busy,
  onRename,
  onDelete,
  loadHistory,
  onOpenRecord,
  onOpenConnect
}: {
  scope: InvestmentScope
  book: Book
  busy: boolean
  onRename: (book: BookInfo, name: string) => Promise<boolean>
  onDelete: (book: BookInfo) => Promise<boolean>
  loadHistory: (bookId: string, beforeRevision?: number) => Promise<PortfolioCommit[]>
  onOpenRecord: () => void
  onOpenConnect: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [editing, setEditing] = useState<{ action: 'rename' | 'delete'; book: BookInfo } | null>(
    null
  )

  return (
    <section
      data-portfolio-book-detail={book.book}
      className="space-y-3 rounded-lg border border-border bg-card p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground break-all">{book.name}</h2>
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
          {scope.kind === 'project' && scope.host === 'local' && book.mode === 'live' && (
            <BotRuleButton
              workspace={scope.workspace}
              source={{ kind: 'portfolio', target: book.book }}
              label={book.name}
              disabled={busy}
            />
          )}
          <LinkedPrograms scope={scope} target={{ kind: 'portfolio', id: book.book }} />
          {book.stale ? (
            <Badge variant="warning">
              {t('investment.data.stale', 'Full holdings update needed')}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            data-portfolio-rename={book.book}
            onClick={() => setEditing({ action: 'rename', book })}
          >
            <Pencil className="size-3" />
            {t('investment.portfolioView.renameAction', 'Rename')}
          </Button>
          <Button
            type="button"
            size="xs"
            variant={historyOpen ? 'secondary' : 'ghost'}
            aria-expanded={historyOpen}
            data-portfolio-history-toggle={book.book}
            onClick={() => {
              setHistoryOpen((prev) => !prev)
            }}
          >
            <History className="size-3" />
            {t('investment.portfolioView.historyAction', 'History')}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost-muted-destructive"
            disabled={busy}
            data-portfolio-delete={book.book}
            onClick={() => setEditing({ action: 'delete', book })}
          >
            <Trash2 className="size-3" />
            {t('investment.portfolioView.deleteAction', 'Delete')}
          </Button>
        </div>
      </div>

      {book.positions.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-muted-foreground">
          <span>
            {t('investment.portfolioView.emptyBookHint', 'No positions in this portfolio yet.')}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-auto min-h-6 max-w-full whitespace-normal"
              onClick={onOpenRecord}
            >
              {t('investment.record', 'Describe holdings in chat')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-auto min-h-6 max-w-full whitespace-normal"
              onClick={onOpenConnect}
            >
              {t('investment.connect', 'Plan a read-only connection')}
            </Button>
          </div>
        </div>
      ) : (
        <Positions
          positions={book.positions}
          scope={scope}
          live={book.mode === 'live' && !book.stale}
        />
      )}

      {historyOpen && (
        <PortfolioHistoryList key={book.revision} bookId={book.book} loadHistory={loadHistory} />
      )}
      {(!!book.observedUs || !!book.committedUs) && (
        <details className="text-2xs text-muted-foreground">
          <summary className="cursor-pointer">
            {t('investment.ledger.source', 'Update times')}
          </summary>
          {!!book.observedUs && (
            <p className="mt-1">
              {t('investment.ledger.sourceTime', 'Data observed {{time}}', {
                time: new Date(book.observedUs / 1000).toLocaleString(locale)
              })}
            </p>
          )}
          {!!book.committedUs && (
            <p className="mt-1">
              {t('investment.ledger.changedTime', 'Holdings updated {{time}}', {
                time: new Date(book.committedUs / 1000).toLocaleString(locale)
              })}
            </p>
          )}
        </details>
      )}
      {editing?.action === 'rename' && (
        <RenamePortfolioDialog
          book={editing.book}
          busy={busy}
          onClose={() => setEditing(null)}
          onSubmit={onRename}
        />
      )}
      {editing?.action === 'delete' && (
        <DeletePortfolioDialog
          book={editing.book}
          busy={busy}
          onClose={() => setEditing(null)}
          onDelete={onDelete}
        />
      )}
    </section>
  )
}
