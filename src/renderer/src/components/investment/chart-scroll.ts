import type { Chart } from 'klinecharts'
import type { ChartBar, Timeframe } from '../../../../shared/rpc-contract/chart-params'

export type ScrollAnchor = {
  prevOffsetRight: number
  atTail: boolean
  anchorTs?: number
  beforeX?: number
}

function extractX(raw: unknown): number | undefined {
  const point = Array.isArray(raw) ? raw[0] : raw
  const x = point && typeof point === 'object' && 'x' in point ? point.x : undefined
  return typeof x === 'number' && Number.isFinite(x) ? x : undefined
}

export function isViewportAtTail(chart: Chart, barCount: number): boolean {
  return !barCount || (chart.getVisibleRange().to >= barCount && chart.getOffsetRightDistance() > 0)
}

export function captureScrollAnchor(chart: Chart, bars: ChartBar[]): ScrollAnchor {
  const prevOffsetRight = chart.getOffsetRightDistance()
  const atTail = !bars.length || (chart.getVisibleRange().to >= bars.length && prevOffsetRight > 0)
  if (atTail || !bars.length) {
    return { prevOffsetRight, atTail }
  }
  const anchorIdx = Math.max(0, Math.min(bars.length - 1, chart.getVisibleRange().to - 2))
  return {
    prevOffsetRight,
    atTail,
    anchorTs: bars[anchorIdx]?.timestamp,
    beforeX: extractX(chart.convertToPixel([{ dataIndex: anchorIdx }]))
  }
}

export function restoreViewportScroll(params: {
  chart: Chart
  anchor: ScrollAnchor
  display: ChartBar[]
  timeframe: boolean
  format: boolean
  symbolChanged: boolean
  resetScroll: boolean
  projected: boolean
  fitTail: (reset?: boolean) => void
  onRangeClamped?: (tf: Timeframe, startsAt: number) => void
  tf: Timeframe
}) {
  const {
    chart,
    anchor: { prevOffsetRight, atTail, anchorTs, beforeX },
    display,
    timeframe,
    format,
    symbolChanged,
    resetScroll,
    projected,
    fitTail,
    onRangeClamped,
    tf
  } = params
  if (timeframe && !atTail && anchorTs !== undefined && display.length) {
    if (anchorTs >= display[0].timestamp && anchorTs <= display.at(-1)!.timestamp) {
      chart.scrollToTimestamp(anchorTs, 0)
    } else {
      fitTail(true)
      chart.scrollToRealTime(0)
      if (anchorTs < display[0].timestamp) {
        onRangeClamped?.(tf, display[0].timestamp)
      }
    }
    return
  }
  if (format || timeframe || (atTail && projected)) {
    fitTail(format || timeframe)
    return
  }
  if (!resetScroll) {
    return
  }
  if (!atTail && anchorTs !== undefined) {
    chart.scrollToTimestamp(anchorTs, 0)
    if (beforeX !== undefined) {
      const afterX = extractX(chart.convertToPixel([{ timestamp: anchorTs }]))
      if (afterX !== undefined && Math.abs(beforeX - afterX) > 0.01) {
        chart.scrollByDistance(beforeX - afterX, 0)
      }
    }
  } else if (atTail && !format && !timeframe && !symbolChanged && prevOffsetRight > 0) {
    chart.setOffsetRightDistance(prevOffsetRight)
  }
}
