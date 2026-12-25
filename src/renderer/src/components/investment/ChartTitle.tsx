import { Copy, FileSpreadsheet } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { useAppStore } from '@/store'
import { appStoreActions } from '@/store/actions'
import { cn } from '@/lib/class-names'
import { toast } from 'sonner'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { normalizeSessionTimezone, type BoundChart, type ChartView } from '../../../../shared/chart'
import { watchChartId } from '../../../../shared/watch-listing'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { isChartReplay } from '../../../../shared/chart-sample'
import { LinkedPrograms } from './programs/LinkedPrograms'
import { ChartActivity } from './ChartActivity'
import {
  formatFreshnessStamp,
  formatHeadlineBasisTag,
  formatHeadlineTooltip,
  formatSignedDelta,
  shortTimezoneLabel
} from './chart-headline-format'
import { formatWatchQuote, watchDeltaToneClass } from './watch-quote-format'
import { ChartActions } from './ChartActions'
import { ChartModeTag } from './ChartModeTag'
import { objectEntityId } from './workspace-object-ref'
import { ChartReplay } from './ChartReplay'
import { chartStatusLabel } from './ChartStatusFooter'
import type { RunChart } from './chart-studies'
import { chartSource } from './chart-labels'
import type { InvestmentModel } from './investment-context'
import { useProjectWatch } from './use-project-watch'
import { lookupChartCatalogMeta, resolveWatchDisplay } from './watch-display'

function HeadlineQuoteReadout({ data }: { data: ChartView }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const headline = data.headline
  if (!headline) {
    return null
  }
  const priceText = headline.price.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 12
  })
  const hasChange = headline.changePercent !== undefined && Number.isFinite(headline.changePercent)
  const direction =
    !hasChange || headline.changePercent === 0
      ? 'flat'
      : headline.changePercent! > 0
        ? 'up'
        : 'down'
  const deltaText =
    headline.delta !== undefined
      ? formatSignedDelta(headline.delta, headline.changePercent, locale)
      : hasChange
        ? `${headline.changePercent!.toLocaleString(locale, {
            signDisplay: 'exceptZero',
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
          })}%`
        : undefined
  const basisTag = formatHeadlineBasisTag(t, headline.basis, headline.session, headline.period)
  const tooltip = formatHeadlineTooltip(t, locale, headline, data.sessionTimezone)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex shrink-0 items-baseline gap-1.5 font-mono tabular-nums">
          <span data-chart-headline-price="" className="text-sm font-semibold text-foreground">
            {priceText}
          </span>
          {deltaText && (
            <span
              data-chart-headline-change=""
              className={cn('text-xs font-medium', watchDeltaToneClass(direction))}
            >
              {deltaText}
            </span>
          )}
          {basisTag && (
            <span className="font-sans text-3xs font-medium text-muted-foreground">{basisTag}</span>
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4}>
        {tooltip}
      </TooltipContent>
    </Tooltip>
  )
}

function ChartTitle({ model, data }: { model: InvestmentModel; data: ChartView }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const symbol = data.objectRef.id
  const watch = useProjectWatch(model.scope)
  const entries = watch && typeof watch === 'object' ? watch.entries : undefined
  const current = entries?.find((item) => watchChartId(item) === symbol)
  const entry = entries ? current : model.assets.find((item) => watchChartId(item) === symbol)
  const position =
    !('id' in data) &&
    !data.sample &&
    !data.synthetic &&
    data.mode === 'live' &&
    current?.quote?.source === 'portfolio'
      ? current.quote
      : undefined
  const watched = entry && resolveWatchDisplay(entry.asset, locale, entry.id)
  const ticker = data.symbol ?? symbol
  const catalog = useMemo(() => lookupChartCatalogMeta(ticker, locale), [locale, ticker])
  const name =
    data.name || watched?.primaryName || (ticker === symbol && catalog?.companyName) || symbol
  const workspace = model.scope.workspace
  const savedName = 'id' in data ? undefined : data.name
  const entityId = objectEntityId(model.scope, { kind: 'chart', objectId: symbol })
  useEffect(() => {
    if (!savedName) {
      return
    }
    const store = useAppStore.getState()
    for (const tab of store.unifiedTabsByWorktree[workspace] ?? []) {
      if (
        tab.contentType === 'investment' &&
        tab.entityId === entityId &&
        tab.label !== savedName
      ) {
        appStoreActions.setTabLabel(tab.id, savedName)
      }
    }
  }, [workspace, entityId, savedName])
  const listing = [
    watched
      ? watched.ticker !== name
        ? watched.ticker
        : undefined
      : ticker !== name
        ? data.symbol
        : undefined,
    watched ? watched.exchange : catalog?.exchange,
    watched?.currency
  ]
    .filter(Boolean)
    .join(' / ')
  const source = chartSource(t, data)
  const copyLabel = t('investment.chart.copyId', 'Copy chart ID')
  const portfolioQuote = position && formatWatchQuote(position, locale)
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      <strong className="min-w-0 max-w-56 truncate text-sm" title={name}>
        {name}
      </strong>
      {listing && (
        <span className="max-w-32 shrink-0 truncate text-xs text-muted-foreground" title={listing}>
          {listing}
        </span>
      )}
      {!('id' in data) && <HeadlineQuoteReadout data={data} />}
      {position && portfolioQuote && (
        <span className="max-w-64 truncate text-xs text-muted-foreground">
          {t('investment.chart.sourcePortfolio', 'Portfolio · {{price}} at {{time}}', {
            price: [portfolioQuote.priceText, portfolioQuote.deltaText].filter(Boolean).join(' '),
            time: new Date(position.observedMs).toLocaleTimeString(locale)
          })}
        </span>
      )}
      {name !== symbol && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={copyLabel}
              onClick={() => {
                void navigator.clipboard.writeText(symbol).then(
                  () => toast.success(t('investment.chart.idCopied', 'Chart ID copied')),
                  () =>
                    toast.error(t('investment.chart.copyFailed', 'Could not copy the chart ID.'))
                )
              }}
            >
              <Copy />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {copyLabel} · {symbol}
          </TooltipContent>
        </Tooltip>
      )}
      {source && source !== name && (
        <span
          className="hidden max-w-56 truncate text-xs text-muted-foreground @xl:block"
          title={source}
        >
          {source}
        </span>
      )}
    </div>
  )
}

export function ChartHeader({
  model,
  data,
  state,
  program,
  pinned,
  run,
  load,
  openCsvOnMount
}: {
  model: InvestmentModel
  data: ChartView
  state: BoundChart
  program?: Pick<BoundChart, 'programId' | 'programStatus'>
  pinned: boolean
  run: RunChart
  load: (file: File) => Promise<void>
  openCsvOnMount: boolean
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const input = useRef<HTMLInputElement>(null)
  const mode = pinned || state.sample ? 'fixed' : (state.mode ?? (state.feed ? 'live' : 'fixed'))
  const rawStatus = pinned
    ? 'Snapshot'
    : isChartReplay(data)
      ? 'Simulation'
      : state.sample
        ? 'Sample'
        : undefined
  const freshnessMs = state.feed?.pricedAt ?? data.headline?.observedMs ?? state.updatedAt
  const tz = normalizeSessionTimezone(data.sessionTimezone)
  const tag = <ChartModeTag mode={mode} feed={state.feed} />
  const workspace = model.scope.workspace
  return (
    <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
      <ChartTitle model={model} data={data} />
      {!pinned && program?.programId ? (
        <LinkedPrograms scope={model.scope} target={{ kind: 'chart', id: state.objectRef.id }}>
          {tag}
        </LinkedPrograms>
      ) : (
        tag
      )}
      {!pinned && !state.sample && !!freshnessMs && freshnessMs > 0 && (
        <span
          data-chart-freshness=""
          title={tz ?? t('investment.chart.utc', 'UTC')}
          className="hidden font-mono text-2xs text-muted-foreground tabular-nums @lg:inline"
        >
          {formatFreshnessStamp(locale, freshnessMs, data.sessionTimezone)}
          {tz ? ` ${shortTimezoneLabel(freshnessMs, tz)}` : ''}
        </span>
      )}
      {!pinned && !state.sample && <ChartActivity state={state} />}
      {rawStatus && (
        <span className="text-2xs text-muted-foreground">
          {pinned && isChartReplay(data)
            ? `${chartStatusLabel(t, 'Simulation')} · ${chartStatusLabel(t, rawStatus)}`
            : chartStatusLabel(t, rawStatus)}
        </span>
      )}
      <div className="ml-auto flex max-w-full flex-wrap items-center gap-1">
        {!pinned && (
          <>
            <ChartReplay model={model} state={state} run={run} />
            <input
              type="file"
              accept=".csv,.json"
              className="hidden"
              ref={input}
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) {
                  void load(f)
                }
              }}
            />
            {state.cursor > 0 && !openCsvOnMount && !state.sample ? (
              <ChartActions
                workspace={workspace}
                scopeKey={state.scopeKey}
                chart={{
                  id: state.objectRef.id,
                  name: state.name ?? state.objectRef.id,
                  mode,
                  cursor: state.cursor
                }}
                importFile={() => input.current?.click()}
              />
            ) : (
              <Button
                size="toolbar"
                variant={openCsvOnMount ? 'default' : 'ghost'}
                onClick={() => input.current?.click()}
              >
                <FileSpreadsheet />
                {t('investment.chart.openCsv', 'Open CSV')}
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
