import { useRef, useState } from 'react'
import { ChartCandlestick, ListChecks, MessageSquarePlus, Search } from 'lucide-react'
import { toast } from 'sonner'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { cn } from '@/lib/class-names'
import { addQuoteToWorkspaceChat } from '../native-chat/selection-quotes/native-chat-workspace-selection'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { ChartActions } from './ChartActions'
import { ChartModeTag, chartModeLabel } from './ChartModeTag'
import { SessionChoices } from './SessionChoices'
import { investmentSessionTabs } from './investment-sessions'
import type { InvestmentModel } from './investment-context'
import { useSavedCharts } from './use-saved-charts'
import { formatHeadlineBasisTag } from './chart-headline-format'
import { formatWatchQuote, watchDeltaToneClass } from './watch-quote-format'

function AskForChart({ model }: { model: InvestmentModel }) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  function append(sessionId: string) {
    const draft = t(
      'investment.chart.request',
      'Create and open a new chart in this Loupist workspace. Ask me which symbol, data source, timeframe and update mode to use. Keep my existing charts unchanged.'
    )
    if (
      model.canUseSession(sessionId) &&
      addQuoteToWorkspaceChat(
        model.scope.workspace,
        { kind: 'structured-session', sessionId },
        draft
      )
    ) {
      setOpen(false)
      toast.success(t('investment.watchAppended', 'Added to the chat draft without sending.'))
    } else {
      toast.error(
        t(
          'investment.appendFailed',
          'The destination could not be verified. Check the conversation and try again.'
        )
      )
    }
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          const tabs = investmentSessionTabs(useAppStore.getState(), model.scope)
          const recent = tabs.sort((a, b) => (b.lastFocusedAt ?? 0) - (a.lastFocusedAt ?? 0))[0]
          if (recent && (recent.lastFocusedAt || tabs.length === 1)) {
            append(recent.entityId)
            return
          }
        }
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <Button size="sm">
          <MessageSquarePlus />
          {t('investment.chart.askAgent', 'Ask agent for a new chart')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" tone="panel" wheelScroll className="w-80">
        <div className="scrollbar-sleek max-h-72 overflow-y-auto text-xs">
          <SessionChoices sessions={model.sessions} choose={append} cancel={() => setOpen(false)} />
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function ChartEmptyState({
  model,
  openCsvOnMount,
  error,
  onSelectFile
}: {
  model: InvestmentModel
  openCsvOnMount: boolean
  error: string
  onSelectFile: (file: File) => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { directory, failed, retry } = useSavedCharts(model.scope)
  const [search, setSearch] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const query = search.trim().toLocaleLowerCase(locale)
  const charts = directory?.charts ?? []
  const visible = query
    ? charts.filter((chart) =>
        [chart.name, chart.id, chart.symbol, chart.tf, chart.source, chartModeLabel(t, chart.mode)]
          .join(' ')
          .toLocaleLowerCase(locale)
          .includes(query)
      )
    : charts
  const placeholder = t('investment.chart.search', 'Search charts')
  return (
    <div
      data-chart-empty-state="true"
      className="scrollbar-sleek min-h-0 min-w-0 flex-1 overflow-y-auto"
    >
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 py-8 @md:px-8 @2xl:py-14">
        <div className="space-y-1">
          <h2 className="text-xl font-semibold">{t('investment.tree.charts', 'Charts')}</h2>
          <p className="text-sm text-muted-foreground">
            {charts.length
              ? t('investment.chart.choose', 'Open a saved chart or ask your agent for a new one.')
              : t(
                  'investment.chart.emptyDescription',
                  'Ask your agent for a chart or choose a symbol from your Watchlist.'
                )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AskForChart model={model} />
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              model.openObject({
                kind: 'watchlist',
                objectId: 'watch',
                label: t('investment.watch', 'Watchlist')
              })
            }
          >
            <ListChecks />
            {t('investment.watch', 'Watchlist')}
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-xs wrap-anywhere text-destructive">
            {error}
          </p>
        )}
        {failed ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            {t('investment.chart.listFailed', 'Could not load saved charts.')}
            <Button variant="outline" size="xs" onClick={retry}>
              {t('investment.chart.retry', 'Retry')}
            </Button>
          </div>
        ) : !directory ? (
          <p className="text-xs text-muted-foreground">
            {t('investment.chart.loading', 'Loading chart…')}
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                {t('investment.chart.saved', 'Saved charts')} · {charts.length}
              </h3>
              {(charts.length >= 6 || search) && (
                <div className="relative w-56 max-w-full">
                  <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    type="search"
                    density="compact"
                    inset="leadingIcon"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    aria-label={placeholder}
                    placeholder={placeholder}
                  />
                </div>
              )}
            </div>
            <ul className="divide-y border-y">
              {visible.map((chart) => {
                const price = formatWatchQuote(
                  chart.close == null
                    ? undefined
                    : { price: chart.close, changePercent: chart.delta },
                  locale
                )
                const basisTag = formatHeadlineBasisTag(
                  t,
                  chart.deltaBasis,
                  chart.deltaSession,
                  chart.deltaPeriod
                )
                const detail = [
                  chart.symbol !== chart.name && chart.symbol,
                  chart.tf,
                  chart.source !== 'No data' && chart.source
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <li key={chart.id} className="flex min-w-0 items-center gap-1 py-1">
                    <Button
                      variant="ghost-inset"
                      className="h-auto min-w-0 flex-1 justify-start text-left"
                      onClick={() =>
                        model.openObject({ kind: 'chart', objectId: chart.id, label: chart.name })
                      }
                    >
                      <ChartCandlestick className="hidden text-muted-foreground @md:block" />
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-medium" title={chart.name}>
                            {chart.name}
                          </span>
                          <ChartModeTag mode={chart.mode} feed={chart.feed} />
                        </span>
                        <span className="truncate text-xs text-muted-foreground" title={detail}>
                          {detail}
                        </span>
                      </span>
                      <span className="grid max-w-2/5 gap-0.5 text-right font-mono tabular-nums">
                        <span className="truncate">{price?.priceText ?? '—'}</span>
                        {price?.deltaText && (
                          <span
                            className={cn('truncate text-xs', watchDeltaToneClass(price.direction))}
                          >
                            {price.deltaText}
                            {basisTag && (
                              <span className="ml-1 font-sans text-3xs text-muted-foreground">
                                {basisTag}
                              </span>
                            )}
                          </span>
                        )}
                      </span>
                    </Button>
                    <ChartActions
                      chart={chart}
                      workspace={model.scope.workspace}
                      scopeKey={directory.scopeKey}
                    />
                  </li>
                )
              })}
              {!visible.length && (
                <li className="py-5 text-center text-xs text-muted-foreground">
                  {query
                    ? t('investment.chart.noMatches', 'No matching charts.')
                    : t('investment.chart.noCharts', 'No charts saved in this workspace yet.')}
                </li>
              )}
            </ul>
          </div>
        )}
        <input
          ref={input}
          type="file"
          accept=".csv,.json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) {
              onSelectFile(file)
            }
          }}
        />
        <Button
          variant={openCsvOnMount ? 'outline' : 'link-muted'}
          size="xs"
          className="self-start"
          onClick={() => input.current?.click()}
        >
          {t('investment.chart.openCsv', 'Open CSV')}
        </Button>
      </div>
    </div>
  )
}
