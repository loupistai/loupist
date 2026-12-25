import { useMemo, useState } from 'react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import type { Choice } from './CatalogReference'
import type { InvestmentModel } from './investment-context'
import { emptyWorkspace } from './investment-state'
import {
  DEFAULT_WATCHLIST_PREFS,
  useInvestmentViewPrefs,
  WATCHLIST_PREFS_KEY
} from './investment-view-prefs'
import { resolveWatchDisplay } from './watch-display'
import { watchChartFallbackQuotes } from './chart-headline-format'
import { useSavedCharts } from './use-saved-charts'
import type { WatchResult, WatchSession, WatchState } from './watch-session'
import { WatchlistControls } from './WatchlistControls'
import { WatchlistRow, type WatchListItem } from './WatchlistRow'

type Saved = Extract<WatchState, { session: WatchSession }>

export function WatchEditor({
  model,
  saved,
  initialEntryId
}: {
  model: InvestmentModel
  saved?: Saved
  initialEntryId?: string
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { actions } = model
  const session = saved?.session
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<'unavailable' | 'changed' | null>(null)
  const [prefs, updatePrefs] = useInvestmentViewPrefs(WATCHLIST_PREFS_KEY, DEFAULT_WATCHLIST_PREFS)

  const needsRead = notice === 'unavailable'
  const full = !!saved && saved.entries.length >= 256
  const { directory } = useSavedCharts(model.scope)
  const fallbackQuotes = useMemo(
    () => (saved ? watchChartFallbackQuotes(saved.entries, directory?.charts ?? []) : {}),
    [saved, directory?.charts]
  )
  const assets: WatchListItem[] = saved?.entries ?? model.assets

  const destination = useMemo(
    () =>
      session?.sessionId
        ? {
            ...model,
            sessions: model.sessions.filter((item) => item.id === session.sessionId),
            canUseSession: (id: string) =>
              id === session.sessionId && session.active() && model.canUseSession(id)
          }
        : model,
    [model, session]
  )

  const sortedAssets = useMemo(() => {
    if (prefs.sortBy === 'added') {
      return assets
    }
    return [...assets].sort((left, right) => {
      const leftDisplay = resolveWatchDisplay(left.asset, locale)
      const rightDisplay = resolveWatchDisplay(right.asset, locale)
      if (prefs.sortBy === 'symbol') {
        return (leftDisplay.ticker || leftDisplay.primaryName).localeCompare(
          rightDisplay.ticker || rightDisplay.primaryName,
          locale
        )
      }
      return leftDisplay.primaryName.localeCompare(rightDisplay.primaryName, locale)
    })
  }, [assets, locale, prefs.sortBy])

  async function runSessionUpdate(operation: Promise<WatchResult | null>): Promise<void> {
    setBusy(true)
    const result = await operation
    if (!session?.active()) {
      return
    }
    setBusy(false)
    if (!result || result === 'changed') {
      setNotice('changed')
    } else if (result === 'unavailable') {
      setNotice('unavailable')
    } else {
      setNotice(null)
      setQuery('')
    }
  }

  function handleSelectCandidate(queryText: string, choice: Choice): void {
    if (full || needsRead || busy) {
      return
    }
    if (session) {
      if (!choice.token) {
        return
      }
      void runSessionUpdate(
        session.save({ name: queryText, market: '', currency: '' }, choice.token)
      )
      return
    }
    const display = resolveWatchDisplay(
      { name: '', market: '', currency: '', candidate: choice.candidate },
      locale
    )
    actions.update({
      asset: {
        name: display.primaryName,
        market: display.exchange,
        currency: '',
        candidate: choice.candidate
      }
    })
    actions.addAsset()
    actions.update({ asset: emptyWorkspace.asset })
    setQuery('')
  }

  function handleAddCustom(fields: {
    name: string
    ticker?: string
    market: string
    currency: string
  }): void {
    if (full || needsRead || busy || !fields.name.trim()) {
      return
    }
    if (session) {
      void runSessionUpdate(session.save(fields))
      return
    }
    actions.update({ asset: fields })
    actions.addAsset()
    actions.update({ asset: emptyWorkspace.asset })
    setQuery('')
  }

  function handleRemove(id: string): void {
    if (needsRead || busy) {
      return
    }
    if (session) {
      void runSessionUpdate(session.remove(id))
    } else {
      actions.removeAsset(id)
    }
  }

  return (
    <div className="space-y-4">
      {!session && (
        <p role="status" className="text-xs text-muted-foreground">
          {t(
            'investment.watchTemporary',
            'This watchlist is temporary. Closing or reloading this window clears it.'
          )}
        </p>
      )}
      <WatchlistControls
        botWorkspace={
          saved && model.scope.host === 'local' && model.scope.kind === 'project'
            ? model.scope.workspace
            : undefined
        }
        count={assets.length}
        query={query}
        setQuery={(next) => {
          if (notice === 'changed') {
            setNotice(null)
          }
          setQuery(next)
        }}
        busy={busy}
        disabled={needsRead || full}
        session={session}
        prefs={prefs}
        updatePrefs={updatePrefs}
        onSelectCandidate={handleSelectCandidate}
        onAddCustom={handleAddCustom}
      />

      {session && (needsRead || full) ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <p role="alert" className="text-foreground">
            {needsRead
              ? t('investment.watchFailed', 'Could not confirm the update. Refresh to sync.')
              : t('investment.watchFull', 'This list has reached the 256-item limit.')}
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void runSessionUpdate(session.refresh())}
          >
            {t('investment.refreshWatch', 'Refresh')}
          </Button>
        </div>
      ) : null}

      {notice === 'changed' ? (
        <p role="alert" className="text-xs text-destructive">
          {t('investment.reuseChanged', 'Could not verify this selection. Search again.')}
        </p>
      ) : null}

      {initialEntryId && !assets.some((item) => item.id === initialEntryId) ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t('investment.watchMissing', 'This item is no longer on the watchlist.')}
        </p>
      ) : null}
      {sortedAssets.length === 0 ? (
        <p className="rounded-lg border border-border bg-card p-5 text-center text-xs text-muted-foreground">
          {t('investment.emptyWatch', 'Add a ticker or company name as a manual label.')}
          {session && (
            <> {t('investment.watchLocalLookup', 'Ticker and FIGI searches use local records.')}</>
          )}
        </p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <ul className="divide-y divide-border">
            {sortedAssets.map((entry) => {
              const fallback = !entry.quote ? fallbackQuotes[entry.id] : undefined
              return (
                <WatchlistRow
                  key={entry.id}
                  entry={fallback ? { ...entry, quote: fallback } : entry}
                  selected={entry.id === initialEntryId}
                  model={model}
                  destination={destination}
                  temporary={!session}
                  prefs={prefs}
                  busy={busy}
                  disabled={needsRead}
                  onRename={
                    session
                      ? (name, ticker) =>
                          void runSessionUpdate(
                            session.save(
                              {
                                name,
                                ticker,
                                market: entry.asset.market,
                                currency: entry.asset.currency
                              },
                              undefined,
                              entry.id
                            )
                          )
                      : undefined
                  }
                  onRemove={handleRemove}
                />
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
