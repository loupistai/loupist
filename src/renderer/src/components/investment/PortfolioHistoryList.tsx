import { useEffect, useState } from 'react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { PortfolioCommit } from '../../../../shared/loupist/portfolio'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { HISTORY_PAGE_SIZE } from './use-portfolio-desk'

function commitActionLabel(
  action: PortfolioCommit['action'],
  t: ReturnType<typeof useTranslate>
): string {
  switch (action) {
    case 'create':
      return t('investment.portfolioView.history.create', 'Created')
    case 'rename':
      return t('investment.portfolioView.history.rename', 'Renamed')
    case 'delete':
      return t('investment.portfolioView.history.delete', 'Deleted')
    case 'undo':
      return t('investment.portfolioView.history.restored', 'Restored')
    case 'snapshot':
      return t('investment.portfolioView.history.snapshot', 'Full update')
    case 'delta':
      return t('investment.portfolioView.history.delta', 'Update')
    case 'legacy':
      return t('investment.portfolioView.history.legacy', 'Imported')
  }
}

type Page = {
  entries: PortfolioCommit[]
  status: 'loading' | 'more' | 'complete' | 'failed'
}

export function PortfolioHistoryList({
  bookId,
  loadHistory
}: {
  bookId: string
  loadHistory: (bookId: string, beforeRevision?: number) => Promise<PortfolioCommit[]>
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [{ entries, status }, setPage] = useState<Page>({ entries: [], status: 'loading' })
  const oldest = entries.at(-1)?.revision

  useEffect(() => {
    if (status !== 'loading') {
      return
    }
    let active = true
    void loadHistory(bookId, oldest)
      .then((next) => {
        if (active) {
          setPage({
            entries: [...entries, ...next],
            status:
              next.length === HISTORY_PAGE_SIZE && next.at(-1)?.revision !== 1 ? 'more' : 'complete'
          })
        }
      })
      .catch(() => {
        if (active) {
          setPage({ entries, status: 'failed' })
        }
      })
    return () => {
      active = false
    }
  }, [bookId, loadHistory, entries, oldest, status])

  if (!entries.length && status === 'complete') {
    return (
      <p className="py-2 text-2xs text-muted-foreground">
        {t('investment.portfolioView.historyEmpty', 'No recorded changes yet.')}
      </p>
    )
  }

  const timeFormat = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
  return (
    <div data-portfolio-history="true" className="space-y-2 border-t border-border/70 pt-3">
      <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
        {t('investment.portfolioView.activityTitle', 'Activity & change history')}
      </h3>
      {entries.length > 0 && (
        <div className="scrollbar-sleek max-h-56 divide-y divide-border/70 overflow-y-auto rounded-lg border border-border/70 bg-muted/20">
          {entries.map((commit) => {
            const timestampUs = commit.committedUs ?? commit.observedUs
            const formattedTime =
              timestampUs > 0 ? timeFormat.format(Math.floor(timestampUs / 1000)) : ''
            const summaryParts = [
              commit.upserts > 0
                ? t('investment.portfolioView.history.updatedCount', '{{count}} updated', {
                    count: commit.upserts
                  })
                : null,
              commit.removed > 0
                ? t('investment.portfolioView.history.removedCount', '{{count}} removed', {
                    count: commit.removed
                  })
                : null
            ].filter(Boolean)
            return (
              <div
                key={commit.revision}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-2xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" compact>
                    {commitActionLabel(commit.action, t)}
                  </Badge>
                  {summaryParts.length > 0 ? (
                    <span className="tabular-nums text-foreground">{summaryParts.join(' · ')}</span>
                  ) : null}
                  {commit.revertedRevision !== undefined ? (
                    <span className="tabular-nums text-muted-foreground">
                      {t(
                        'investment.portfolioView.history.revertedFrom',
                        'From version {{revision}}',
                        {
                          revision: commit.revertedRevision
                        }
                      )}
                    </span>
                  ) : null}
                  <span className="font-mono text-3xs tabular-nums text-muted-foreground">
                    v{commit.revision}
                  </span>
                </div>
                {formattedTime ? (
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {formattedTime}
                  </span>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
      {status === 'loading' && (
        <p role="status" className="py-2 text-2xs text-muted-foreground">
          {t('investment.portfolioView.historyLoading', 'Loading history…')}
        </p>
      )}
      {status === 'failed' && (
        <p role="alert" className="text-xs text-destructive">
          {t('investment.portfolioView.historyLoadFailed', 'Could not load history.')}
        </p>
      )}
      {(status === 'more' || status === 'failed') && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => setPage({ entries, status: 'loading' })}
        >
          {status === 'failed'
            ? t('common.retry', 'Retry')
            : t('investment.portfolioView.loadEarlierHistory', 'Load earlier changes')}
        </Button>
      )}
    </div>
  )
}
