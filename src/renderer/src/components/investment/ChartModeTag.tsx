import { Clock3, Radio, Camera } from 'lucide-react'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { useNowSnapshot } from '@/lib/window-activity/use-now'
import { chartStatusLabel } from './ChartStatusFooter'
import { feedStatus, type Feed, type ChartMode } from '../../../../shared/chart'
import { Badge } from '../ui/badge'

export function chartModeLabel(t: Translate, mode: ChartMode) {
  switch (mode) {
    case 'live':
      return t('investment.chart.status.live', 'Live')
    case 'batch':
      return t('investment.chart.status.batch', 'Batch')
    case 'fixed':
      return t('investment.chart.status.fixed', 'Fixed')
  }
}

export function ChartModeTag({
  mode,
  feed,
  compact = false
}: {
  mode: ChartMode
  feed?: Feed
  compact?: boolean
}) {
  const t = useTranslate()
  const status = useNowSnapshot(
    1000,
    (now) => feedStatus(feed, now),
    mode === 'live' && !!feed && !feed.reconnecting
  )
  const detail = mode === 'live' && status !== 'Live' ? chartStatusLabel(t, status) : undefined
  const Icon = { live: Radio, batch: Clock3, fixed: Camera }[mode]
  return (
    <Badge
      data-chart-mode={mode}
      className={compact ? 'text-2xs' : undefined}
      variant={
        mode === 'live'
          ? detail
            ? 'warning'
            : 'success'
          : mode === 'fixed'
            ? 'compactMuted'
            : 'compactOutline'
      }
    >
      {!compact && <Icon />}
      {compact ? (
        <span className="grid justify-items-center">
          {(['live', 'batch', 'fixed'] as const).map((value) => (
            <span
              key={value}
              aria-hidden={value !== mode}
              className="col-start-1 row-start-1 aria-hidden:invisible"
            >
              {chartModeLabel(t, value)}
            </span>
          ))}
        </span>
      ) : (
        chartModeLabel(t, mode)
      )}
      {detail && <span className={compact ? 'sr-only' : 'hidden @sm:inline'}>· {detail}</span>}
    </Badge>
  )
}
