import { useRef } from 'react'
import { useWindowedVirtualizer } from '@/lib/list-interaction/use-windowed-command-virtualizer'
import { useStore } from 'zustand'
import type { ChartReadout } from './chart-studies'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { isIntraday, priceChangePercent, type ChartView } from '../../../../shared/chart'
import { Button } from '../ui/button'
import { formatChartTime, formatSignedDelta, shortTimezoneLabel } from './chart-headline-format'
import { chartFieldLabels } from './chart-labels'
const fields = ['open', 'high', 'low', 'close', 'volume'] as const

export function ChartTable({
  data,
  choose
}: {
  data: ChartView
  choose?: (index: number, extend: boolean) => void
}) {
  const t = useTranslate()
  const headings = chartFieldLabels(t)
  const scroll = useRef<HTMLDivElement>(null)
  const {
    virtualizer: list,
    virtualItems: items,
    totalSize
  } = useWindowedVirtualizer<HTMLTableRowElement>({
    count: data.bars.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 32,
    overscan: 10
  })
  const zoneLabel = isIntraday(data.tf)
    ? shortTimezoneLabel(data.bars[0]?.timestamp ?? 0, data.sessionTimezone)
    : t('investment.chart.utc', 'UTC')
  return (
    <div ref={scroll} className="min-h-40 flex-1 overflow-auto scrollbar-sleek">
      <table className="w-full text-right font-mono text-xs tabular-nums">
        <thead className="sticky top-0 bg-muted">
          <tr>
            <th className="p-2 text-left">{zoneLabel}</th>
            {fields.map((key) => (
              <th key={key} className="p-2 capitalize">
                {headings[key]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr aria-hidden>
            <td colSpan={6} style={{ height: items[0]?.start ?? 0 }} />
          </tr>
          {items.map(({ index }) => {
            const row = data.bars[index]
            return (
              <tr
                key={row.timestamp}
                data-index={index}
                ref={list.measureElement}
                className="border-b hover:bg-accent"
              >
                <td className="text-left">
                  {choose ? (
                    <Button
                      size="toolbar"
                      variant="ghost"
                      onClick={(e) => choose(index, e.shiftKey)}
                    >
                      {formatChartTime(row.timestamp, data.tf, data.sessionTimezone)}
                    </Button>
                  ) : (
                    <span className="px-2">
                      {formatChartTime(row.timestamp, data.tf, data.sessionTimezone)}
                    </span>
                  )}
                </td>
                {fields.map((key) => (
                  <td key={key} className="px-2">
                    {row[key] ?? '—'}
                  </td>
                ))}
              </tr>
            )
          })}
          <tr aria-hidden>
            <td colSpan={6} style={{ height: totalSize - (items.at(-1)?.end ?? 0) }} />
          </tr>
        </tbody>
      </table>
    </div>
  )
}

export function Legend({ data, readout }: { data: ChartView; readout: ChartReadout }) {
  const index = useStore(readout.store, (state) => state.index)
  const locale = useIntlLocale()
  const i = data.bars[index] ? index : data.bars.length - 1
  const bar = data.bars[i]
  if (!bar) {
    return null
  }
  const base = i > 0 ? data.bars[i - 1].close : data.previousClose
  const delta = base == null ? undefined : bar.close - base
  const percent = priceChangePercent(bar.close, base)
  const color = !delta ? 'text-foreground' : delta > 0 ? 'text-status-success' : 'text-destructive'
  const intraday = isIntraday(data.tf)
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1 font-mono text-2xs tabular-nums">
      <span className="text-muted-foreground">
        {formatChartTime(bar.timestamp, data.tf, data.sessionTimezone)}
        {intraday ? ` ${shortTimezoneLabel(bar.timestamp, data.sessionTimezone)}` : ''}
      </span>
      {fields.map((key) => (
        <span key={key} className={key === 'volume' ? 'text-foreground' : color}>
          <span className="text-muted-foreground">{key[0].toUpperCase()} </span>
          {bar[key]?.toLocaleString(locale, {
            maximumFractionDigits: 16,
            minimumFractionDigits: key === 'volume' ? 0 : 2
          }) ?? '—'}
        </span>
      ))}
      {delta != null && (
        <span data-chart-bar-delta="" className={color}>
          <span className="text-muted-foreground">{data.tf} Δ </span>
          {formatSignedDelta(delta, percent, locale)}
        </span>
      )}
    </div>
  )
}

export function ChartHints({
  scaleFallback,
  coverage,
  bars
}: {
  scaleFallback: boolean
  coverage: { volume: boolean; candles: boolean }
  bars: ChartView['bars']
}) {
  const t = useTranslate()
  return (
    <>
      {' '}
      {scaleFallback && (
        <p className="px-3 text-xs text-muted-foreground">
          {t(
            'investment.chart.linearFallback',
            'Using a linear scale because the series includes zero or negative prices.'
          )}
        </p>
      )}
      {!!bars.length && !coverage.candles && (
        <p className="px-3 py-1 text-xs text-muted-foreground">
          {t(
            'investment.chart.lineHint',
            'Showing closing prices. Candles need open, high and low for every bar.'
          )}
        </p>
      )}
      {!!bars.length && !coverage.volume && (
        <p className="px-3 text-xs text-muted-foreground">
          {t(
            'investment.study.volumeMissing',
            'Some bars lack volume. Indicators that use volume are hidden.'
          )}
        </p>
      )}
    </>
  )
}
