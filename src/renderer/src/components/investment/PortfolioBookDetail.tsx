import type { InvestmentScope } from './investment-state'
import { useMemo, useState } from 'react'
import { History, MessageSquarePlus, Pencil, Trash2 } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { Book, BookInfo, PortfolioCommit } from '../../../../shared/loupist/portfolio'
import { BotRuleButton } from './BotRuleButton'
import { LinkedPrograms } from './programs/LinkedPrograms'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { computePortfolioAllocation, formatPortfolioTotalsWithTone } from './portfolio-review'
import { DeletePortfolioDialog, RenamePortfolioDialog } from './PortfolioBookDialogs'
import { PortfolioHistoryList } from './PortfolioHistoryList'
import { PortfolioPositionsTable, pnlToneClass } from './PortfolioPositionsTable'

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
  const { allocation, valuationTotals, pnlTotals, cashTotals } = useMemo(() => {
    const allocation = computePortfolioAllocation(book.positions, locale)
    const cashAmounts = book.positions
      .filter((row) => row.isCash)
      .map(({ quantity, unit, currency }) => ({ amount: quantity, unit, currency }))
    const valuationTotals = formatPortfolioTotalsWithTone(
      book.positions.map((row) => row.valuation),
      locale
    )
    const pnlTotals = formatPortfolioTotalsWithTone(
      book.positions.map((row) => row.unrealizedPnl),
      locale
    )
    const cashTotals = formatPortfolioTotalsWithTone(cashAmounts, locale)
    return { allocation, valuationTotals, pnlTotals, cashTotals }
  }, [book.positions, locale])

  return (
    <section
      data-portfolio-book-detail={book.book}
      className="space-y-4 rounded-xl border border-border bg-card p-5 text-xs shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground break-all">
              {book.name}
            </h2>
            <Badge variant={book.mode === 'paper' ? 'secondary' : 'outline'} compact>
              {book.mode === 'paper'
                ? t('investment.programs.paper', 'Paper')
                : t('investment.chart.status.live', 'Live')}
            </Badge>
            {book.stale ? (
              <Badge variant="warning" compact>
                {t('investment.data.stale', 'Full holdings update needed')}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {scope.kind === 'project' && scope.host === 'local' && book.mode === 'live' && (
              <BotRuleButton
                workspace={scope.workspace}
                source={{ kind: 'portfolio', target: book.book }}
                label={book.name}
                disabled={busy}
              />
            )}
            <LinkedPrograms scope={scope} target={{ kind: 'portfolio', id: book.book }} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={onOpenRecord}>
            <MessageSquarePlus className="size-3" />
            {t('investment.portfolioView.recordUpdate', 'Record update')}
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

      {book.positions.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5 @lg:grid-cols-3">
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3.5 py-2.5">
            <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              {t('investment.portfolioView.valuation', 'Valuation')}
            </p>
            <div className="mt-1 space-y-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
              {valuationTotals.totals.length === 0
                ? '—'
                : valuationTotals.totals.map((item) => <p key={item.id}>{item.text}</p>)}
            </div>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3.5 py-2.5">
            <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              {t('investment.portfolioView.kpi.unrealizedPnl', 'Unrealized P&L')}
            </p>
            <div className="mt-1 space-y-0.5 font-mono text-xs font-semibold tabular-nums">
              {pnlTotals.totals.length === 0
                ? '—'
                : pnlTotals.totals.map((item) => (
                    <p key={item.id} className={pnlToneClass(item.sign)}>
                      {item.signedText}
                    </p>
                  ))}
            </div>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3.5 py-2.5">
            <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              {t('investment.portfolioView.kpi.cash', 'Cash')}
            </p>
            <div className="mt-1 space-y-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
              {cashTotals.totals.length === 0 ? (
                <p className="font-sans font-normal text-muted-foreground">
                  {t('investment.portfolioView.noCashRecorded', 'No cash recorded')}
                </p>
              ) : (
                cashTotals.totals.map((item) => <p key={item.id}>{item.text}</p>)
              )}
            </div>
          </div>
        </div>
      )}

      {book.positions.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border px-4 py-5 text-muted-foreground">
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
        <PortfolioPositionsTable
          positions={book.positions}
          singleCurrencyWeights={allocation.singleCurrencyWeights}
          scope={scope}
          live={book.mode === 'live' && !book.stale}
        />
      )}

      {historyOpen && (
        <PortfolioHistoryList key={book.revision} bookId={book.book} loadHistory={loadHistory} />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5 text-2xs text-muted-foreground">
        {book.observedUs || book.committedUs ? (
          <details>
            <summary className="cursor-pointer hover:text-foreground">
              {t('investment.ledger.source', 'Update times')}
            </summary>
            <div className="mt-1 space-y-0.5 tabular-nums">
              {!!book.observedUs && (
                <p>
                  {t('investment.ledger.sourceTime', 'Data observed {{time}}', {
                    time: new Date(book.observedUs / 1000).toLocaleString(locale)
                  })}
                </p>
              )}
              {!!book.committedUs && (
                <p>
                  {t('investment.ledger.changedTime', 'Holdings updated {{time}}', {
                    time: new Date(book.committedUs / 1000).toLocaleString(locale)
                  })}
                </p>
              )}
            </div>
          </details>
        ) : (
          <span />
        )}
        <span className="font-mono tabular-nums">
          {t('investment.portfolioView.version', 'Version {{revision}}', {
            revision: book.revision
          })}
        </span>
      </div>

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
