import type { ChartBar, Drawing } from '../../../../shared/rpc-contract/chart-params'
import type { Translate } from '@/i18n/use-translate'
import type { ChartView } from '../../../../shared/chart'
import { isChartReplay } from '../../../../shared/chart-sample'

export function chartBarCount(t: Translate, total: number) {
  return total === 1
    ? t('investment.chart.oneBar', '1 bar')
    : t('investment.chart.bars', '{{total}} bars', { total })
}

export function chartFieldLabels(t: Translate) {
  return {
    open: t('investment.chart.colOpen', 'Open'),
    high: t('investment.chart.colHigh', 'High'),
    low: t('investment.chart.colLow', 'Low'),
    close: t('investment.chart.colClose', 'Close'),
    volume: t('investment.chart.colVolume', 'Volume'),
    added: t('investment.chart.added', 'Added')
  }
}

export function chartTime(ms: number) {
  return new Date(ms)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')
    .replace(/ 00:00$/, '')
}

export function chartSource(t: Translate, data: ChartView) {
  if (isChartReplay(data)) {
    return t('investment.chart.simulatedMinutes', 'Simulated minute bars')
  }
  if (data.sample) {
    return t('investment.chart.simulatedDays', 'Sample data · USD')
  }
  return data.source === 'No data' ? '' : data.source
}

export function pricePrecision(bars: ChartBar[], start = 0, minimum = 2) {
  let precision = minimum
  for (let i = start; i < bars.length; i++) {
    const { open, high, low, close } = bars[i]
    for (const value of [open, high, low, close]) {
      if (value == null || Number.isInteger(value)) {
        continue
      }
      const [mantissa, exponent] = String(value).split('e')
      const decimals = (mantissa.split('.')[1]?.length ?? 0) - Number(exponent ?? 0)
      const abs = Math.abs(value)
      const cap = abs >= 1000 ? 2 : abs >= 100 ? 4 : abs >= 1 ? 6 : 16
      precision = Math.max(precision, Math.min(cap, decimals))
    }
  }
  return precision
}

export function drawingLabels(t: Translate, drawing?: Drawing) {
  return {
    trend: t('investment.chart.trend', 'Trendline'),
    level: t('investment.chart.level', 'Horizontal level'),
    ray:
      drawing?.kind === 'ray' && drawing.points.length === 1
        ? t('investment.chart.ray', 'Horizontal ray')
        : t('investment.chart.slopedRay', 'Ray'),
    extended: t('investment.chart.extended', 'Extended line'),
    vertical: t('investment.chart.vertical', 'Vertical line'),
    channel: t('investment.chart.channel', 'Parallel channel'),
    fib: t('investment.chart.fib', 'Fibonacci retracement'),
    ruler: t('investment.chart.ruler', 'Price and bar range'),
    zone: t('investment.chart.zone', 'Price zone'),
    text: t('investment.chart.text', 'Text callout'),
    buy: t('investment.chart.buyMarker', 'Buy'),
    sell: t('investment.chart.sellMarker', 'Sell'),
    earnings: t('investment.chart.earningsMarker', 'Earnings'),
    news: t('investment.chart.newsMarker', 'News')
  }
}
