import { init, dispose, type KLineData } from 'klinecharts'
import { isIntraday, normalizeSessionTimezone } from '../../../../shared/chart'
import type { ChartBar, ChartLayout, Timeframe } from '../../../../shared/rpc-contract/chart-params'
import type { StudyInstance } from '../../../../shared/chart-compute/model'
import { studyLead } from '../../../../shared/chart-compute/ta-kernel'
import { pricePrecision } from './chart-labels'
import { chartMarks } from './chart-marks'
import { studyPlots } from './chart-study-plots'
import { style } from './chart-theme'
import { chartPanes } from './chart-panes'
import {
  PERIOD_TYPES,
  balancedBarSpace,
  headlineDirection,
  pushOrResetBars,
  rangeBarSpace,
  toCandle,
  type ChartGestures,
  type ChartViewportAdapter,
  type HeadlineDirection,
  type PaneBounds
} from './chart-viewport'

export type ChartEngineCallbacks = {
  onAtLatestChange?: (atLatest: boolean) => void
  onRangeClamped?: (tf: Timeframe, startsAt: number) => void
}

export function mountChart(
  node: HTMLElement,
  hover: (index: number) => void,
  onPanes: (panes: Record<string, PaneBounds>) => void,
  gestures: ChartGestures,
  callbacks: ChartEngineCallbacks = {}
): ChartViewportAdapter {
  const chart = init(node, {
    timezone: 'UTC',
    decimalFold: { format: String },
    hotkey: { enabled: false },
    layout: { pane: { minHeight: 72, height: 100, dragEnabled: true } }
  })
  if (!chart) {
    throw new Error('Chart unavailable')
  }
  const plots = studyPlots(chart, node)
  const panes = chartPanes(chart, node, onPanes, gestures.resize)
  const marks = chartMarks(chart, node, gestures, panes.axisId)
  let offset = 0
  let revision: number | undefined
  const barColor = (index: number) => plots.barColor(index - offset)
  let tf: Timeframe | undefined
  let activeTz = 'UTC'
  let lastDirection: HeadlineDirection | undefined
  let line: boolean | undefined
  let atLatest = true
  let projection = 0
  let bars: ChartBar[] = []
  let studies: StudyInstance[] = []
  let layout: ChartLayout = {}
  let fittedSpace = chart.getBarSpace().bar
  let push: ((bar: KLineData) => void) | undefined
  chart.setDataLoader({
    getBars: ({ callback }) =>
      callback(
        bars.map((bar, i) => toCandle(bar, i + offset)),
        false
      ),
    subscribeBar: ({ callback }) => {
      push = callback
    },
    unsubscribeBar: () => {
      push = undefined
    }
  })

  const syncAtLatest = () => {
    const next = !bars.length || chart.getVisibleRange().to >= bars.length - 1
    if (next !== atLatest) {
      atLatest = next
      callbacks.onAtLatestChange?.(next)
    }
  }
  const fitTail = (reset = false) => {
    const maxMargin = node.clientWidth / 3
    if (reset || chart.getBarSpace().bar === fittedSpace) {
      fittedSpace = balancedBarSpace(node.clientWidth, bars.length, projection, !!line)
      chart.setBarSpace(fittedSpace)
    }
    const space = Math.min(maxMargin, (projection + 1) * chart.getBarSpace().bar)
    chart.setOffsetRightDistance(Math.max(line ? 16 : 52, projection ? space : 0))
  }

  let crosshairX: number | undefined
  const clearCrosshair = () => {
    crosshairX = undefined
  }
  const syncHover = () => {
    if (crosshairX === undefined) {
      return
    }
    const p = chart.convertFromPixel([{ x: crosshairX }])
    hover((Array.isArray(p) ? p[0] : p)?.dataIndex ?? -1)
  }
  chart.subscribeAction('onCrosshairChange', (event) => {
    if (event && typeof event === 'object' && 'x' in event && typeof event.x === 'number') {
      crosshairX = event.x
      syncHover()
    }
  })
  chart.subscribeAction('onVisibleRangeChange', () => {
    syncHover()
    syncAtLatest()
  })
  node.addEventListener('mouseleave', clearCrosshair)
  const resize = new ResizeObserver(() => {
    if (node.clientWidth && node.clientHeight) {
      const atTail = chart.getVisibleRange().to >= bars.length
      chart.resize()
      if (atTail) {
        fitTail()
      }
      panes.measure()
      syncAtLatest()
    }
  })
  resize.observe(node)
  const theme = new MutationObserver(() => {
    style(chart, node, layout.series ?? 'candles', barColor, lastDirection)
    marks.refreshTheme()
    plots.update(studies, true, layout.leftAxis)
  })
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })

  return {
    update(data, change, nextLayout, nextStudies, display) {
      const series = nextLayout.series ?? 'candles'
      const nextLine = series === 'area'
      const switching = layout.series !== series
      if (switching && (layout.series === 'heikin' || series === 'heikin')) {
        change = 'reset'
      }
      layout = nextLayout
      const old = chart.getVisibleRange()
      const atTail = !bars.length || old.to >= bars.length
      const right =
        !atTail && bars.length
          ? bars[Math.min(bars.length - 1, Math.max(0, old.to - 1))]?.timestamp
          : undefined
      const format = line !== nextLine
      const timeframe = tf !== data.tf
      const nextDir = headlineDirection(data)
      const countChanged = bars.length !== display.length
      const nextTz = isIntraday(data.tf)
        ? (normalizeSessionTimezone(data.sessionTimezone) ?? 'UTC')
        : 'UTC'
      if (nextTz !== activeTz) {
        activeTz = nextTz
        chart.setTimezone(nextTz)
      }
      const roll =
        data.roll &&
        data.roll.baseRevision === revision &&
        !switching &&
        !timeframe &&
        series !== 'heikin' &&
        change === 'reset'
          ? data.roll
          : undefined
      revision = data.revision
      bars = display
      if (timeframe || format) {
        clearCrosshair()
      }
      if (format || switching || lastDirection !== nextDir) {
        line = nextLine
        lastDirection = nextDir
        chart.setLayoutOptions({ barSpaceLimit: { max: line ? 1024 : 50 } })
        style(chart, node, series, barColor, lastDirection)
      }
      const symbol = chart.getSymbol()
      const precision =
        typeof change === 'number'
          ? pricePrecision(data.bars, change, symbol?.pricePrecision)
          : roll
            ? pricePrecision(data.bars, roll.from, symbol?.pricePrecision)
            : change === 'same' && symbol
              ? symbol.pricePrecision
              : pricePrecision(data.bars)
      const symbolChanged = symbol?.ticker !== data.objectRef.id
      if (!symbolChanged && symbol && precision !== symbol.pricePrecision) {
        symbol.pricePrecision = precision
      }
      if (symbolChanged) {
        chart.setSymbol({ ticker: data.objectRef.id, pricePrecision: precision })
      }
      if (timeframe) {
        tf = data.tf
        chart.setPeriod({ type: PERIOD_TYPES[tf], span: Number.parseInt(tf, 10) })
      } else if (!symbolChanged && change !== 'same') {
        offset = pushOrResetBars(chart, bars, change, roll, push, offset)
      }
      const lead = data.studyValues ? 0 : Math.max(0, ...nextStudies.map(studyLead))
      const projected = projection !== lead
      projection = lead
      if (timeframe && !atTail && right !== undefined && display.length) {
        if (right >= display[0].timestamp && right <= display.at(-1)!.timestamp) {
          chart.scrollToTimestamp(right, 0)
        } else {
          fitTail(true)
          chart.scrollToRealTime(0)
          if (right < display[0].timestamp) {
            callbacks.onRangeClamped?.(data.tf, display[0].timestamp)
          }
        }
      } else if (format || timeframe || (atTail && (projected || (line && countChanged)))) {
        fitTail(format || timeframe)
      } else if (
        right !== undefined &&
        symbol?.ticker === data.objectRef.id &&
        (format || change === 'reset' || symbolChanged)
      ) {
        chart.scrollToTimestamp(right, 0)
      }
      studies = nextStudies
      plots.update(studies, symbolChanged, layout.leftAxis, data.bars)
      panes.update(studies, layout)
      syncAtLatest()
    },
    zoomToRange(fromMs, toMs) {
      if (!bars.length) {
        return
      }
      const { space, offsetRight } = rangeBarSpace(
        bars,
        fromMs,
        toMs,
        node.clientWidth,
        projection,
        !!line
      )
      chart.setLayoutOptions({ barSpaceLimit: { min: 1, max: line ? 1024 : 50 } })
      chart.setBarSpace(space)
      chart.setOffsetRightDistance(offsetRight)
      chart.scrollToRealTime(0)
      syncAtLatest()
    },
    scrollToLatest() {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      chart.scrollToRealTime(reduced ? 0 : 200)
      syncAtLatest()
    },
    visible(value: boolean) {
      if (value) {
        resize.observe(node)
        panes.observe(true)
      } else {
        resize.disconnect()
        panes.observe(false)
      }
    },
    setValues: plots.setValues,
    paint: marks.paint,
    timestamp(x, y) {
      for (const paneId of panes.ids()) {
        const pane = chart.getSize(paneId, 'main')
        if (
          !pane ||
          x < pane.left ||
          x >= pane.left + pane.width ||
          y < pane.top ||
          y >= pane.top + pane.height
        ) {
          continue
        }
        const points = chart.convertFromPixel([{ x: x - pane.left }], {
          paneId,
          yAxisId: panes.axisId(paneId),
          absolute: true
        })
        const index = (Array.isArray(points) ? points[0] : points)?.dataIndex
        if (index != null) {
          return bars[Math.max(0, Math.min(bars.length - 1, index))]?.timestamp
        }
      }
      return undefined
    },
    destroy() {
      theme.disconnect()
      resize.disconnect()
      panes.destroy()
      marks.destroy()
      node.removeEventListener('mouseleave', clearCrosshair)
      dispose(chart)
    }
  }
}
