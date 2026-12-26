import { shallow } from '@/store/shallow'
import { memo, useEffect, useRef } from 'react'
import { isWatchTicker } from '../../../../shared/watch-listing'
import { WatchlistCustomFormPopover } from './WatchlistCustomFormPopover'
import { LineChart, X } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { WatchEntry } from '../../../../shared/desktop-assets'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { WatchCitationPopover } from './CatalogReference'
import type { InvestmentModel } from './investment-context'
import type { WatchlistViewPrefs } from './investment-view-prefs'
import { resolveWatchDisplay, watchListingLabel } from './watch-display'
import { WatchQuoteValue } from './WatchQuoteValue'

export type WatchListItem = Omit<WatchEntry, 'status'> & { status?: WatchEntry['status'] }

export const WatchlistRow = memo(
  function WatchlistRow({
    entry,
    fallback,
    selected,
    model,
    destination,
    temporary,
    prefs,
    busy,
    disabled,
    onRename,
    onRemove
  }: {
    entry: WatchListItem
    fallback?: WatchEntry['quote']
    selected: boolean
    model: InvestmentModel
    destination: InvestmentModel
    temporary: boolean
    prefs: WatchlistViewPrefs
    busy: boolean
    disabled: boolean
    onRename?: (entry: WatchListItem, name: string, ticker: string) => void
    onRemove: (id: string) => void
  }): React.JSX.Element {
    const t = useTranslate()
    const locale = useIntlLocale()
    const row = useRef<HTMLLIElement>(null)
    useEffect(() => {
      if (selected) {
        row.current?.scrollIntoView({ block: 'nearest' })
      }
    }, [selected])
    const display = resolveWatchDisplay(entry.asset, locale, entry.id)

    const quote = entry.quote ?? fallback
    const metaParts = [
      prefs.showTicker && display.ticker !== display.primaryName ? display.ticker : '',
      prefs.showExchange ? display.exchange : '',
      prefs.showCurrency && quote?.currency !== display.currency ? display.currency : ''
    ].filter(Boolean)

    const listing = watchListingLabel(display)
    const quoteText = [listing, entry.asset.candidate?.securityType, display.figi]
      .filter(Boolean)
      .join('\n')

    const openChart = (): void => {
      model.openObject(
        {
          kind: 'chart',
          objectId: display.chartSymbol,
          label: listing
        },
        'open-beside',
        { kind: 'user' }
      )
    }

    const ticker = entry.asset.ticker ?? entry.asset.name.trim()
    const Listing = temporary ? 'div' : 'button'
    const openChartLabel = t('investment.openChartForAsset', 'Open chart')
    const removeLabel = t('investment.unwatch', 'Remove')
    const unavailableStatus =
      entry.status === 'changed' || entry.status === 'missing'
        ? entry.status === 'changed'
          ? t('investment.referenceChanged', 'Updated')
          : t('investment.referenceMissing', 'Offline')
        : null

    return (
      <li
        ref={row}
        aria-current={selected || undefined}
        className={cn(
          selected && 'bg-accent',
          'group flex flex-col gap-1.5 px-3 @lg:flex-row @lg:items-center @lg:justify-between @lg:gap-3 transition-colors hover:bg-accent/50',
          prefs.density === 'compact' ? 'py-1.5' : 'py-2.5'
        )}
      >
        <Listing
          type={temporary ? undefined : 'button'}
          onClick={temporary ? undefined : openChart}
          aria-label={
            temporary ? undefined : [listing, unavailableStatus].filter(Boolean).join(' · ')
          }
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="truncate text-sm font-medium text-foreground">
                {display.primaryName}
              </span>
              {metaParts.length > 0 ? (
                <span className="max-w-full truncate font-mono text-2xs text-muted-foreground">
                  {metaParts.join(' · ')}
                </span>
              ) : null}
              {prefs.showFigi && display.figi ? (
                <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground @md:inline-block">
                  {display.figi}
                </span>
              ) : null}
              {unavailableStatus ? (
                <span className="shrink-0 text-2xs text-muted-foreground">{unavailableStatus}</span>
              ) : null}
            </div>
            {prefs.showNotes && display.note ? (
              <p className="truncate text-2xs text-muted-foreground">{display.note}</p>
            ) : null}
          </div>
        </Listing>

        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 @lg:justify-end">
          {quote && <WatchQuoteValue quote={quote} />}
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 @max-lg:ml-auto @max-lg:opacity-100">
            {!temporary && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted-inset"
                    aria-label={openChartLabel}
                    onClick={openChart}
                  >
                    <LineChart />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={4}>
                  {openChartLabel}
                </TooltipContent>
              </Tooltip>
            )}
            {onRename && entry.status === 'manual' && isWatchTicker(ticker) ? (
              <WatchlistCustomFormPopover
                disabled={disabled}
                busy={busy}
                initialQuery={entry.asset.name}
                renameTicker={ticker}
                onAddCustom={({ name }) => onRename(entry, name, ticker)}
              />
            ) : null}
            <WatchCitationPopover
              model={destination}
              keepFocus={!temporary}
              quoteText={quoteText}
              disabled={busy}
            />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted-destructive"
                  aria-label={removeLabel}
                  disabled={busy || disabled}
                  onClick={() => onRemove(entry.id)}
                >
                  <X />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {removeLabel}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </li>
    )
  },
  ({ fallback: left, ...before }, { fallback: right, ...after }) =>
    shallow(left, right) && shallow(before, after)
)
