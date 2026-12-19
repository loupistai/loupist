import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { ChartView } from '../../../../shared/chart'
import type { Tool } from './chart-viewport'
import { drawingSteps } from '../../../../shared/rpc-contract/chart-params'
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
  agents,
  revision
}: {
  tool: Tool
  snapshot: boolean
  barsCount: number
  events: ChartView['events']
  drawings: ChartView['drawings']
  agents: boolean
  revision: number
}) {
  const t = useTranslate()

  return (
    <div className="flex items-center justify-between gap-2 border-t px-3 py-1 text-2xs text-muted-foreground">
      <span className="truncate">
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
            : [
                ...events,
                ...drawings.flatMap((d) =>
                  (agents || d.author === 'user') && d.event ? [d.event] : []
                )
              ]
                .map((e) => (e.eventDate ? `${e.text} (${e.eventDate})` : e.text))
                .join(' · ') || chartBarCount(t, barsCount)}
      </span>
      <span className="shrink-0">{t('investment.chart.credit', 'KLineChart')}</span>
    </div>
  )
}
