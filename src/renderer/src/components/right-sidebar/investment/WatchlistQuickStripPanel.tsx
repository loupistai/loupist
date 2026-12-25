import { useMemo } from 'react'
import { Columns2, LineChart } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useInvestment, useInvestmentContext } from '@/components/investment/investment-context'
import { watchChartFallbackQuotes } from '@/components/investment/chart-headline-format'
import { useProjectWatch } from '@/components/investment/use-project-watch'
import { useSavedCharts } from '@/components/investment/use-saved-charts'
import { resolveWatchDisplay } from '@/components/investment/watch-display'
import { WatchQuoteValue } from '@/components/investment/WatchQuoteValue'

export function WatchlistQuickStripPanel(): React.JSX.Element {
  const t = useTranslate()
  const scope = useInvestmentContext()

  if (!scope) {
    return (
      <div className="p-3 text-xs text-muted-foreground">
        {t('investment.unavailable', 'This view is unavailable in the current workspace.')}
      </div>
    )
  }

  return <WatchlistStripBody scope={scope} />
}

function WatchlistStripBody({
  scope
}: {
  scope: NonNullable<ReturnType<typeof useInvestmentContext>>
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const model = useInvestment(scope)
  const watch = useProjectWatch(scope)
  const { directory } = useSavedCharts(scope)
  const fallbackQuotes = useMemo(
    () =>
      watch && typeof watch === 'object'
        ? watchChartFallbackQuotes(watch.entries, directory?.charts ?? [])
        : {},
    [watch, directory?.charts]
  )
  const watchQuotesById =
    watch && typeof watch === 'object'
      ? new Map(watch.entries.map((entry) => [entry.id, entry.quote]))
      : undefined
  const entries = watch && typeof watch === 'object' ? watch.entries : model.assets
  const items = entries.map((entry) => {
    const display = resolveWatchDisplay(entry.asset, locale, entry.id)
    const quote = watchQuotesById?.get(entry.id) ?? fallbackQuotes[entry.id]
    return {
      id: entry.id,
      title: display.primaryName,
      chartSymbol: display.chartSymbol,
      secondary: [
        display.ticker,
        display.exchange,
        display.currency !== quote?.currency && display.currency
      ]
        .filter(Boolean)
        .join(' · '),
      quote
    }
  })

  return (
    <div className="@container scrollbar-sleek flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs">
      <div className="flex items-center justify-between border-b border-border pb-2">
        <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('investment.watch', 'Watchlist')}
        </p>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() =>
            model.openObject(
              { kind: 'watchlist', objectId: 'watch', label: t('investment.watch', 'Watchlist') },
              'focus',
              { kind: 'user' }
            )
          }
        >
          {t('investment.watchOpenFull', 'Manage')}
        </Button>
      </div>

      {watch === null && (
        <p role="status" className="text-muted-foreground">
          {t(
            'investment.watchTemporary',
            'This watchlist is temporary. Closing or reloading this window clears it.'
          )}
        </p>
      )}
      {items.length === 0 ? (
        <p className="py-4 text-center text-muted-foreground">
          {t('investment.emptyWatchShort', 'No watched assets yet.')}
        </p>
      ) : (
        <ul className="space-y-1">
          {items.map((item) => {
            if (watch === null) {
              return (
                <li key={item.id} className="flex min-w-0 flex-wrap items-center gap-1.5 py-1">
                  <span className="truncate font-medium">{item.title}</span>
                  {item.secondary && (
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {item.secondary}
                    </span>
                  )}
                </li>
              )
            }
            const sideLabel = t('investment.openBeside', 'Open {{view}} to the side', {
              view: item.title
            })
            return (
              <li key={item.id} className="group flex items-center gap-1 rounded-md">
                <Button
                  type="button"
                  size="menu"
                  variant="ghost-inset"
                  className="h-auto min-w-0 flex-1"
                  onClick={() =>
                    model.openObject(
                      { kind: 'chart', objectId: item.chartSymbol, label: item.title },
                      'focus',
                      { kind: 'user' }
                    )
                  }
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 @sm:flex-row @sm:items-center">
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 pr-2 text-left">
                      <LineChart className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate font-medium text-foreground">
                        {item.title}
                      </span>
                      {item.secondary ? (
                        <span className="max-w-2/3 shrink-0 truncate @sm:max-w-1/2 font-mono text-2xs text-muted-foreground">
                          {item.secondary}
                        </span>
                      ) : null}
                    </span>
                    {item.quote && <WatchQuoteValue quote={item.quote} compact />}
                  </span>
                </Button>
                <span className="inline-flex shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-muted-inset"
                        aria-label={sideLabel}
                        onClick={() =>
                          model.openObject(
                            { kind: 'chart', objectId: item.chartSymbol, label: item.title },
                            'open-beside',
                            { kind: 'user' }
                          )
                        }
                      >
                        <Columns2 className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={4}>
                      {sideLabel}
                    </TooltipContent>
                  </Tooltip>
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
