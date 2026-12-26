import { useStore } from 'zustand'
import { Copy, Quote, X } from 'lucide-react'
import { toast } from 'sonner'
import { decimalFormats } from '../../../../shared/loupist/decimal'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { priceChangePercent, type ChartCoverage, type ChartView } from '../../../../shared/chart'
import { activePlots, plotStyle } from '../../../../shared/chart-compute'
import { Button } from '../ui/button'
import { formatChartTimeWithZone, formatSignedDelta } from './chart-headline-format'
import { chartFieldLabels } from './chart-labels'
import { AgentBadge, StudyAction } from './ChartStudyActions'
import {
  fieldLabel,
  hasVisiblePlots,
  studySummary,
  studyUnavailable,
  studyVisible,
  type ChartReadout
} from './chart-studies'
import { plotColor } from './chart-viewport'

const fields = ['open', 'high', 'low', 'close', 'volume'] as const

export function ChartDataWindow({
  data,
  coverage,
  pinned,
  readout,
  cite,
  close
}: {
  data: ChartView
  coverage: ChartCoverage
  pinned: boolean
  readout: ChartReadout
  cite: (timestamp: number) => void
  close: () => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const exact = decimalFormats(locale).exact
  const { index, rows, errors } = useStore(readout.store)
  const at = data.bars[index] ? index : data.bars.length - 1
  const bar = data.bars[at]
  const base = at > 0 ? data.bars[at - 1].close : data.previousClose
  const delta = base == null ? undefined : bar.close - base
  const percent = priceChangePercent(bar.close, base)
  const labels = chartFieldLabels(t)
  const utc = new Date(bar.timestamp).toISOString()
  const stamp = formatChartTimeWithZone(locale, bar.timestamp, data.tf, data.sessionTimezone)
  const items = data.studies.map((study) => {
    const row = rows[study.id]?.[at]
    const unavailable =
      pinned && !data.studyValues
        ? t('investment.study.notCaptured', 'Values not captured')
        : (errors[study.id]?.message ?? studyUnavailable(t, study, coverage))
    const plots = activePlots(study).filter(
      (p) => p.kind === 'plot' || (study.origin.kind === 'script' && p.kind !== 'fill')
    )
    return { study, row, unavailable, plots }
  })
  const pending = items.some(({ row, unavailable }) => !unavailable && !row)
  async function copy() {
    const payload = {
      object: data.objectRef.id,
      timeframe: data.tf,
      revision: data.revision,
      utc,
      bar,
      studies: items.map(({ study, row, plots }) => ({
        id: study.id,
        type: study.origin.type,
        ...(study.origin.kind === 'script'
          ? { slug: study.origin.slug, versionHash: study.origin.versionHash }
          : {}),
        params: study.params,
        values: Object.fromEntries(plots.map(({ key }) => [key, row?.[key] ?? null]))
      }))
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2))
      toast.success(t('investment.study.copied', 'Bar and indicator values copied'))
    } catch {
      toast.error(t('investment.study.copyFailed', 'Could not copy values.'))
    }
  }
  const title = t('investment.study.data', 'Data window')
  return (
    <aside
      aria-label={title}
      className="flex max-h-56 min-h-0 w-full shrink-0 flex-col border-t bg-card text-xs text-card-foreground @3xl:max-h-none @3xl:w-64 @3xl:border-t-0 @3xl:border-l"
    >
      <div className="flex items-center justify-between gap-1 border-b px-3 py-1.5">
        <h3 className="font-medium">{title}</h3>
        <div className="flex items-center gap-1">
          <StudyAction
            label={t('investment.study.copy', 'Copy exact values')}
            disabled={pending}
            onClick={() => void copy()}
          >
            <Copy className="size-3.5" />
          </StudyAction>
          {!pinned && (
            <StudyAction
              label={t('investment.study.cite', 'Cite this bar')}
              disabled={pending}
              onClick={() => cite(bar.timestamp)}
            >
              <Quote className="size-3.5" />
            </StudyAction>
          )}
          <StudyAction label={t('investment.close', 'Close')} onClick={close}>
            <X className="size-3.5" />
          </StudyAction>
        </div>
      </div>
      <div className="flex items-center justify-between gap-1 px-3 py-1">
        <time className="font-mono text-2xs text-muted-foreground" dateTime={utc}>
          {stamp}
        </time>
        <Button size="xs" variant="ghost" disabled={index < 0} onClick={() => readout.hover(-1)}>
          {t('investment.study.latest', 'Latest')}
        </Button>
      </div>
      <div className="min-h-0 flex-1 select-text divide-y overflow-y-auto px-3 pb-2 font-mono text-2xs tabular-nums scrollbar-sleek">
        <dl className="space-y-1 py-2">
          {fields.map((field) => (
            <div key={field} className="flex flex-wrap justify-between gap-x-2">
              <dt className="font-sans text-muted-foreground">{labels[field]}</dt>
              <dd className="ml-auto wrap-anywhere">
                {bar[field] == null ? '—' : exact.format(bar[field])}
              </dd>
            </div>
          ))}
          <div className="flex flex-wrap justify-between gap-x-2">
            <dt className="font-sans text-muted-foreground">
              {t('investment.chart.barChange', 'Change')} ({data.tf})
            </dt>
            <dd
              className={cn(
                'ml-auto wrap-anywhere',
                !delta ? 'text-foreground' : delta > 0 ? 'text-status-success' : 'text-destructive'
              )}
            >
              {delta == null ? '—' : formatSignedDelta(delta, percent, locale)}
            </dd>
          </div>
        </dl>
        {items.map(({ study, plots, row, unavailable }) => (
          <section key={study.id} className="space-y-1.5 py-2">
            <h4 className="flex flex-wrap items-center gap-1.5 font-sans text-xs font-medium wrap-anywhere">
              {studySummary(study)}
              {study.author === 'agent' && <AgentBadge />}
              {(!studyVisible(study, data.tf) || !hasVisiblePlots(study)) && (
                <span className="text-2xs font-normal text-muted-foreground">
                  {t('investment.study.hidden', 'Hidden')}
                </span>
              )}
            </h4>
            {unavailable ? (
              <p className="font-sans text-muted-foreground">{unavailable}</p>
            ) : (
              <dl className="space-y-1">
                {plots.map((plot) => {
                  const style = plotStyle(study, plot)
                  const value = row?.[plot.key]
                  return (
                    <div
                      key={plot.key}
                      className="flex flex-wrap items-baseline justify-between gap-x-1"
                    >
                      <dt className="flex items-center gap-1.5 font-sans text-muted-foreground">
                        <span
                          className="size-1.5 shrink-0 rounded-full"
                          aria-hidden="true"
                          style={{
                            background: plotColor(
                              plot,
                              style,
                              row ?? {},
                              bar,
                              study.styles[plot.key]?.color
                            )
                          }}
                        />
                        {study.origin.kind === 'script' ? plot.label : fieldLabel(t, plot.label)}
                      </dt>
                      <dd className="ml-auto text-right wrap-anywhere">
                        {typeof value === 'number'
                          ? exact.format(value)
                          : (value ?? (row ? '—' : '…'))}
                      </dd>
                    </div>
                  )
                })}
              </dl>
            )}
          </section>
        ))}
      </div>
    </aside>
  )
}
