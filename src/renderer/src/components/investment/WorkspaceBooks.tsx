import { AlertTriangle, FileDiff } from 'lucide-react'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type { Position } from '../../../../shared/rpc-contract/loupist-params'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { SecuritySurface } from '../ui/security-surface'
import {
  formatExactQuantity,
  formatPortfolioAmount,
  formatPositionMeta,
  portfolioUnit,
  proposalDiff,
  summarizeProposalChanges
} from './portfolio-review'
import type { useWorkspaceData } from './WorkspaceData'

function PositionIdentity({ row }: { row: Position }) {
  const meta = formatPositionMeta(row)
  return (
    <div className="min-w-0">
      <p className="truncate font-medium text-foreground">{row.name}</p>
      {meta ? <p className="truncate font-mono text-2xs text-muted-foreground">{meta}</p> : null}
    </div>
  )
}

function qtyText(row: Position, locale: string) {
  return `${formatExactQuantity(row.quantity.value, locale)} ${portfolioUnit(row)}`
}

export function WorkspaceBooks({ data }: { data: ReturnType<typeof useWorkspaceData> }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { books, selector, busy, api, run } = data
  if (!data.error && !books?.superseded?.length && !books?.pending.length) {
    return null
  }
  return (
    <div className="space-y-3 text-xs">
      {data.error && (
        <p role="alert" className="text-destructive">
          {books
            ? t(
                'investment.portfolioView.changeFailed',
                'Could not save the change. Check the latest portfolio and try again.'
              )
            : t('investment.data.failed', 'Workspace data unavailable. Refresh and try again.')}
        </p>
      )}
      {books?.superseded?.map((p) => (
        <details
          key={p.id}
          className="rounded-xl border border-border bg-muted/20 px-4 py-2.5 break-all text-muted-foreground"
        >
          <summary className="cursor-pointer hover:text-foreground">
            {p.frame.book} ·{' '}
            {t(
              'investment.data.superseded',
              'Superseded by revision {{revision}}. Submit a new proposal against the latest book.',
              { revision: p.supersededBy }
            )}
          </summary>
          <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-border/60 bg-background/60 p-2.5 font-mono text-2xs">
            {JSON.stringify(p.frame, null, 2)}
          </pre>
        </details>
      ))}
      {books?.pending.map((p) => {
        const currentBook = books.books.find((b) => b.book === p.frame.book)
        const changes = summarizeProposalChanges(p)
        const hasVisibleChanges =
          changes.added.length > 0 || changes.updated.length > 0 || changes.removed.length > 0
        const summaryParts = [
          changes.added.length > 0
            ? t('investment.portfolioView.proposal.addedCount', '+{{count}} added', {
                count: changes.added.length
              })
            : null,
          changes.updated.length > 0
            ? t('investment.portfolioView.proposal.updatedCount', '{{count}} updated', {
                count: changes.updated.length
              })
            : null,
          changes.removed.length > 0
            ? t('investment.portfolioView.proposal.removedCount', '−{{count}} removed', {
                count: changes.removed.length
              })
            : null
        ].filter(Boolean)

        return (
          <SecuritySurface key={p.id}>
            <section className="overflow-hidden rounded-xl border border-border bg-card shadow-xs">
              <div className="flex flex-wrap items-start gap-2.5 px-4 py-3.5">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <FileDiff className="size-3.5" aria-hidden />
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="break-all text-sm font-semibold text-foreground">
                      {currentBook?.name ?? p.frame.book}
                    </h3>
                    <Badge variant="warning" compact>
                      {books.pending.length === 1
                        ? t('investment.tree.proposed', '1 pending')
                        : t('investment.data.review', 'Pending review')}
                    </Badge>
                  </div>
                  <p className="text-2xs tabular-nums text-muted-foreground">
                    {p.frame.kind === 'snapshot'
                      ? t('investment.portfolioView.history.snapshot', 'Full update')
                      : t('investment.portfolioView.history.delta', 'Update')}{' '}
                    · {t('investment.data.revision', 'Revision')} {p.frame.baseRevision}
                    {summaryParts.length > 0 ? ` · ${summaryParts.join(' · ')}` : ''}
                  </p>
                </div>
              </div>

              <div className="space-y-3 px-4 pb-3.5">
                {(p.undo || p.frame.observedUs < (currentBook?.observedUs ?? 0)) && (
                  <p className="flex items-start gap-2 rounded-lg border border-status-warning-border bg-status-warning-background/40 px-3 py-2 text-xs text-status-warning-text">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                    <span>
                      {t(
                        'investment.data.resetClock',
                        'Approval resets the book event time. History is retained.'
                      )}
                    </span>
                  </p>
                )}

                {hasVisibleChanges ? (
                  <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/60 bg-muted/15">
                    {changes.added.map((row) => (
                      <div
                        key={`add:${row.positionId}`}
                        className="flex flex-wrap items-center gap-2.5 px-3 py-2"
                      >
                        <Badge variant="success" compact>
                          {t('investment.portfolioView.proposal.added', 'Added')}
                        </Badge>
                        <div className="min-w-0 flex-1">
                          <PositionIdentity row={row} />
                        </div>
                        <div className="text-right font-mono tabular-nums">
                          <p className="text-xs font-medium text-foreground">
                            {qtyText(row, locale)}
                          </p>
                          {row.valuation ? (
                            <p className="text-2xs text-muted-foreground">
                              {formatPortfolioAmount(row.valuation, locale)}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    ))}
                    {changes.updated.map(({ before, after }) => {
                      const qtyChanged =
                        before.quantity.value !== after.quantity.value ||
                        before.unit !== after.unit ||
                        before.currency !== after.currency
                      const valChanged =
                        JSON.stringify(before.valuation) !== JSON.stringify(after.valuation)
                      return (
                        <div
                          key={`upd:${after.positionId}`}
                          className="flex flex-wrap items-center gap-2.5 px-3 py-2"
                        >
                          <Badge variant="secondary" compact>
                            {t('investment.portfolioView.proposal.updated', 'Updated')}
                          </Badge>
                          <div className="min-w-0 flex-1">
                            <PositionIdentity row={after} />
                          </div>
                          <div className="text-right font-mono tabular-nums">
                            {qtyChanged ? (
                              <p className="text-xs">
                                <span className="text-muted-foreground">
                                  {qtyText(before, locale)}
                                </span>
                                <span className="mx-1.5 text-muted-foreground">→</span>
                                <span className="font-medium text-foreground">
                                  {qtyText(after, locale)}
                                </span>
                              </p>
                            ) : (
                              <p className="text-xs text-foreground">{qtyText(after, locale)}</p>
                            )}
                            {valChanged && after.valuation ? (
                              <p className="text-2xs text-muted-foreground">
                                {before.valuation
                                  ? `${formatPortfolioAmount(before.valuation, locale)} → `
                                  : ''}
                                {formatPortfolioAmount(after.valuation, locale)}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      )
                    })}
                    {changes.removed.map((row) => (
                      <div
                        key={`rem:${row.positionId}`}
                        className="flex flex-wrap items-center gap-2.5 px-3 py-2"
                      >
                        <Badge variant="destructive" compact>
                          {t('investment.portfolioView.proposal.removed', 'Removed')}
                        </Badge>
                        <div className="min-w-0 flex-1">
                          <PositionIdentity row={row} />
                        </div>
                        <div className="text-right font-mono tabular-nums text-muted-foreground">
                          <p className="text-xs line-through">{qtyText(row, locale)}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}

                {changes.unchangedCount > 0 ? (
                  <p className="text-2xs tabular-nums text-muted-foreground">
                    {t('investment.portfolioView.proposal.unchanged', '{{count}} unchanged', {
                      count: changes.unchangedCount
                    })}
                  </p>
                ) : null}

                <details className="rounded-lg border border-border/60 bg-muted/20 px-3 py-1.5 text-2xs text-muted-foreground">
                  <summary className="cursor-pointer font-medium hover:text-foreground">
                    {t('investment.portfolioView.proposal.technicalDetails', 'Technical details')}
                  </summary>
                  <div className="mt-2 space-y-2.5">
                    <div className="scrollbar-sleek max-h-64 divide-y divide-border/60 overflow-auto font-mono">
                      {proposalDiff(p, currentBook).map(({ field, before, after }) => (
                        <div key={field} className="grid grid-cols-3 gap-2 break-all py-1">
                          <span className="text-foreground">{field}</span>
                          <span className="text-muted-foreground">{before}</span>
                          <span>→ {after}</span>
                        </div>
                      ))}
                    </div>
                    <pre className="scrollbar-sleek max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border/60 bg-background/60 p-2 font-mono">
                      {JSON.stringify(p.frame, null, 2)}
                    </pre>
                  </div>
                </details>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-4 py-2.5">
                <p className="text-2xs text-muted-foreground">
                  {t(
                    'investment.portfolioView.proposal.reviewHint',
                    'Review position changes before saving. History is kept.'
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void run(async () =>
                        api?.portfolio({
                          action: 'discard',
                          proposalId: p.id,
                          selector,
                          requestId: createNonSecureContextUuid()
                        })
                      )
                    }
                  >
                    {t('investment.holdingDiscard', 'Discard')}
                  </Button>
                  <Button
                    size="xs"
                    disabled={busy}
                    onClick={() =>
                      void run(async () =>
                        api?.portfolio({
                          action: 'apply',
                          proposalId: p.id,
                          expectedRevision: p.frame.baseRevision,
                          selector,
                          requestId: createNonSecureContextUuid()
                        })
                      )
                    }
                  >
                    {p.before.length > 1 || p.after.length > 1
                      ? t('investment.data.apply', 'Apply changes')
                      : t('investment.ledger.apply', 'Apply')}
                  </Button>
                </div>
              </div>
            </section>
          </SecuritySurface>
        )
      })}
    </div>
  )
}
