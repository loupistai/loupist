import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { ChartView } from '../../../../shared/chart'
import { CHART_RANGES, type ChartRangeId, type Tool } from './chart-viewport'
import { drawingSteps } from '../../../../shared/rpc-contract/chart-params'
import { Button } from '../ui/button'
import { chartBarCount } from './chart-labels'

export function chartStatusLabel(t: Translate, rawStatus: string): string {
  switch (rawStatus) {
    case 'Snapshot':
      return t('investment.chart.status.snapshot', 'Snapshot')
    case 'Sample':
      return t('investment.chart.status.sample', 'Sample')
    case 'Simulation':
      return t('investment.chart.status.simulation', 'Simulation')
    case 'Live':
      return t('investment.chart.status.live', 'Live')
    case 'Waiting':
      return t('investment.chart.status.waitingForPrice', 'Waiting for price')
    case 'Stale':
      return t('investment.chart.status.stale', 'Delayed')
    case 'Reconnecting':
      return t('investment.chart.status.reconnecting', 'Reconnecting')
    case 'Offline':
      return t('investment.chart.status.offline', 'Offline')
    default:
      return rawStatus
  }
}

export function ChartStatusFooter({
  tool,
  snapshot,
  barsCount,
  events,
  drawings,
  revision,
  onRangeJump
}: {
  tool: Tool
  snapshot: boolean
  barsCount: number
  events: ChartView['events']
  drawings: ChartView['drawings']
  revision: number
  onRangeJump?: (range: ChartRangeId) => void
}) {
  const t = useTranslate()

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t px-3 py-1 text-2xs text-muted-foreground">
      <span className="min-w-0 truncate">
        {tool !== 'pan'
          ? tool === 'select'
            ? t('investment.chart.selectHint', 'Drag across bars or use Shift + arrows')
            : drawingSteps(tool) === 3
              ? t('investment.chart.threeSteps', 'Click two prices, then place the parallel line')
              : drawingSteps(tool) === 2
                ? t('investment.chart.twoSteps', 'Click two points on the price chart')
                : t('investment.chart.priceStep', 'Click the price chart to place')
          : snapshot
            ? `${chartBarCount(t, barsCount)} · ${t('investment.version', 'v{{number}}', { number: revision })}`
            : [...events, ...drawings.flatMap((d) => (d.event ? [d.event] : []))]
                .map((e) => (e.eventDate ? `${e.text} (${e.eventDate})` : e.text))
                .join(' · ') || chartBarCount(t, barsCount)}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {onRangeJump && barsCount > 1 && (
          <div
            className="flex items-center gap-0.5"
            role="group"
            aria-label={t('investment.chart.rangeJump', 'Range')}
          >
            {CHART_RANGES.map((range) => (
              <Button
                key={range}
                type="button"
                size="xs-tight"
                variant="ghost-muted-inset"
                data-chart-range={range}
                onClick={() => onRangeJump(range)}
              >
                <span className="font-mono text-2xs">{range}</span>
              </Button>
            ))}
          </div>
        )}
        <span className="shrink-0">{t('investment.chart.credit', 'KLineChart')}</span>
      </div>
    </div>
  )
}
