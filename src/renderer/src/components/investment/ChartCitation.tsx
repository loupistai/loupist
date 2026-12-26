import { useTranslate, useIntlLocale } from '@/i18n/use-translate'
import { useState } from 'react'
import { Quote, X } from 'lucide-react'
import type { ChartComparison, CitationSnapshot } from '../../../../shared/chart'
import { instanceSpec, visibleValuePlots } from '../../../../shared/chart-compute'
import { chartLink } from '../../../../shared/loupist/object-link'
import { fieldLabel, studySummary, studyVisible } from './chart-studies'
import { packedColor } from './chart-viewport'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { addQuoteToWorkspaceChat } from '../native-chat/selection-quotes/native-chat-workspace-selection'
import type { InvestmentModel } from './investment-context'
import type { Session } from './investment-state'
import { chartTerminalDrafts } from './chart-terminal-drafts'
import { chartBarCount, chartFieldLabels, chartSource } from './chart-labels'
import { formatChartTimeWithZone } from './chart-headline-format'
import { decimalFormats } from '../../../../shared/loupist/decimal'

export function ChartCitation({
  model,
  snapshot,
  scopeKey,
  hide,
  pinned
}: {
  model: InvestmentModel
  snapshot: CitationSnapshot
  scopeKey: string
  hide: () => void
  pinned: boolean
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const exact = decimalFormats(locale).exact
  const value = (n: number | undefined | null) => (n == null ? '—' : exact.format(n))
  const chartTime = (ms: number) =>
    formatChartTimeWithZone(locale, ms, snapshot.tf, snapshot.sessionTimezone)
  const [draft, setDraft] = useState('')
  const [terminals, setTerminals] = useState<ReturnType<typeof chartTerminalDrafts>>([])
  const destinations = [...model.sessions, ...terminals]
  const [comparison, setComparison] = useState<ChartComparison>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [error, setError] = useState(false)
  const {
    objectRef: { id },
    tf,
    bars,
    from,
    to,
    events
  } = snapshot
  const studyLabel = (key: string, plot?: string) => {
    const study = snapshot.studies.find((s) => s.id === key)
    if (!study) {
      return key
    }
    const field = plot && instanceSpec(study).plots.find((p) => p.key === plot)
    const title = studySummary(study)
    return field && field.label !== study.origin.type
      ? `${title} · ${study.origin.kind === 'script' ? field.label : fieldLabel(t, field.label)}`
      : title
  }
  async function compare() {
    if (comparison) {
      setComparison(undefined)
      return
    }
    setBusy(true)
    setFailed(false)
    setUnsupported(false)
    try {
      const result = await window.api.assets?.chart({
        selector: `id:${model.scope.workspace}`,
        objectId: id,
        expectedScope: scopeKey,
        command: { action: 'compare', revision: snapshot.id }
      })
      setComparison(result?.comparison)
      setFailed(!result?.comparison)
    } catch (error) {
      setUnsupported(error instanceof Error && error.message.includes('Unsupported timeframe'))
      setFailed(true)
    }
    setBusy(false)
  }
  const range = `${id} · ${tf} · ${chartTime(from)}${to === from ? '' : ` – ${chartTime(to)}`}`
  const source = chartSource(t, snapshot)
  const labels = chartFieldLabels(t)
  const count = chartBarCount(t, bars.length)
  const details = [
    source,
    ...[...events, ...snapshot.drawings.flatMap((d) => (d.event ? [d.event] : []))].map((e) =>
      t('investment.chart.eventDates', '{{text}} · Event {{event}} · Published {{published}}', {
        text: e.text,
        event: e.eventDate,
        published: e.publishedAt ?? t('investment.chart.unknown', 'unknown')
      })
    )
  ]
    .filter(Boolean)
    .join(' · ')
  const link = chartLink(id, snapshot.id)
  const values = snapshot.studies
    .filter((s) => studyVisible(s, tf))
    .flatMap((study) => {
      const last = snapshot.studyValues?.[study.id]?.at(-1)
      const plots = visibleValuePlots(study)
        .filter(({ key }) => last?.[key] !== undefined)
        .map(({ key, label }) =>
          label === study.origin.type
            ? value(last?.[key])
            : `${study.origin.kind === 'script' ? label : fieldLabel(t, label)} ${value(last?.[key])}`
        )
      return plots.length ? [`${studySummary(study)} · ${plots.join(' · ')}`] : []
    })
  const quote = [
    range,
    details,
    t(
      'investment.chart.citationVersion',
      'Chart revision {{citation}} · data v{{version}} · {{bars}}',
      {
        citation: snapshot.id,
        version: snapshot.revision,
        bars: count
      }
    ),
    `${labels.close} ${value(bars[0]?.close)}${bars.length > 1 ? ` → ${value(bars.at(-1)?.close)}` : ''}`,
    ...values,
    link && `[${snapshot.id.slice(0, 8)}](${link})`,
    draft
  ]
    .filter(Boolean)
    .join('\n')
  const append = (destination: Session | (typeof terminals)[number]) => {
    const target =
      'target' in destination
        ? chartTerminalDrafts(model.scope).find((chat) => chat.id === destination.id)?.target
        : model.canUseSession(destination.id) && {
            kind: 'structured-session' as const,
            sessionId: destination.id
          }
    if (!target || !addQuoteToWorkspaceChat(model.scope.workspace, target, quote)) {
      setError(true)
      return
    }
    setError(false)
    setDraft('')
  }
  return (
    <div className="space-y-1 border-t bg-card px-3 py-2 text-xs">
      {!snapshot.studyValues && snapshot.studies.length > 0 && (
        <p className="text-muted-foreground">
          {t('investment.chart.noSavedValues', 'This citation has no saved indicator values.')}
        </p>
      )}
      {failed && (
        <p role="alert">
          {unsupported
            ? t(
                'investment.chart.compareUnavailable',
                'Latest prices are unavailable for this interval.'
              )
            : t(
                'investment.chart.compareFailed',
                'Could not compare with the latest prices. Try again.'
              )}
        </p>
      )}
      {comparison && (
        <div className="max-h-24 overflow-auto scrollbar-sleek">
          <p className="text-muted-foreground">
            {t(
              'investment.chart.compareBasis',
              'Original settings · {{source}} · data v{{version}}',
              { source: comparison.source, version: comparison.revision }
            )}
          </p>
          {snapshot.historyStart !== undefined &&
            comparison.historyStart !== snapshot.historyStart && (
              <p>
                {t(
                  'investment.chart.compareHistory',
                  'Price history now starts on {{date}}. Earlier prices can affect indicator values.',
                  { date: chartTime(comparison.historyStart) }
                )}
              </p>
            )}
          {comparison.unavailable?.length && (
            <p>
              {t(
                'investment.script.unavailable',
                'Could not recalculate {{names}} on the latest prices.',
                { names: comparison.unavailable.map((key) => studyLabel(key)).join(', ') }
              )}
            </p>
          )}
          {comparison.edits.length > 0 && (
            <p>
              {t(
                'investment.chart.compareEdits',
                'Changed or removed since selection · {{names}}',
                { names: comparison.edits.map((key) => studyLabel(key)).join(', ') }
              )}
            </p>
          )}
          {comparison.bars.map((c) => (
            <div className="font-mono" key={c.timestamp + c.field}>
              {chartTime(c.timestamp)} · {labels[c.field]} {value(c.before)} → {value(c.after)}
            </div>
          ))}
          {comparison.plots.map((c) => {
            const color = c.plot.endsWith('$color')
            const label = color
              ? t('investment.study.plotColor', '{{plot}} color', {
                  plot: studyLabel(c.id, c.plot.slice(0, -'$color'.length))
                })
              : studyLabel(c.id, c.plot)
            const before = color ? packedColor(c.before) : value(c.before)
            const after = color ? packedColor(c.after) : value(c.after)
            return (
              <div className="font-mono" key={c.timestamp + c.id + c.plot}>
                {chartTime(c.timestamp)} · {label} {before ?? '—'} → {after ?? '—'}
              </div>
            )
          })}
          {comparison.bars.length + comparison.plots.length < comparison.total && (
            <p>
              {t(
                'investment.chart.compareLimit',
                'Showing up to 500 price changes and 500 indicator changes.'
              )}
            </p>
          )}
        </div>
      )}
      <div className="flex items-center gap-1">
        <Button
          variant="secondary"
          size="pill"
          className="min-w-0 max-w-full shrink"
          title={snapshot.id}
          onClick={() =>
            model.openObject(
              { kind: 'chart', objectId: id, revision: pinned ? undefined : snapshot.id },
              'focus'
            )
          }
        >
          <Quote />
          <span className="truncate">
            {range} · {count} · {snapshot.id.slice(0, 8)}
          </span>
        </Button>
        <span
          className="hidden min-w-0 flex-1 truncate text-muted-foreground @lg:block"
          title={details}
        >
          {details.slice(source.length + 3) || source}
        </span>
        <Button
          size="toolbar"
          variant="outline"
          onClick={() => void compare()}
          aria-expanded={!!comparison}
          disabled={busy}
        >
          {!comparison
            ? t('investment.chart.compare', 'Compare latest')
            : comparison.total === 1
              ? t('investment.chart.compareOne', 'Compare latest · 1 change')
              : t('investment.chart.compareLatest', 'Compare latest · {{total}} changes', {
                  total: comparison.total
                })}
        </Button>
        {!pinned && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('investment.chart.dismiss', 'Dismiss citation')}
            onClick={hide}
          >
            <X />
          </Button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Input
          aria-label={t('investment.chart.question', 'Chart question')}
          className="h-7 min-w-0 flex-1"
          placeholder={t('investment.chart.ask', 'Ask about the selected bars…')}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <DropdownMenu
          onOpenChange={(open) => {
            if (open) {
              setTerminals(chartTerminalDrafts(model.scope))
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button size="toolbar">{t('investment.chart.draft', 'Add to draft')}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {destinations.map((s) => (
              <DropdownMenuItem key={s.id} onSelect={() => append(s)}>
                {s.label}
              </DropdownMenuItem>
            ))}
            {!destinations.length && (
              <DropdownMenuItem disabled>
                {t('investment.chart.chat', 'Open a workspace chat to attach this range')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => void navigator.clipboard.writeText(quote)}>
              {t('investment.chart.copy', 'Copy citation and question')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {error && (
        <p role="alert">{t('investment.chart.unavailable', 'The chat is no longer available.')}</p>
      )}
    </div>
  )
}
