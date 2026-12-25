import { init, dispose, type KLineData } from 'klinecharts'
import { isIntraday, normalizeSessionTimezone } from '../../../../shared/chart'
import type { ChartBar, ChartLayout, Timeframe } from '../../../../shared/rpc-contract/chart-params'
import type { StudyInstance } from '../../../../shared/chart-compute/model'
import { studyLead } from '../../../../shared/chart-compute/ta-kernel'
import { pricePrecision } from './chart-labels'
import { chartMarks } from './chart-marks'
import { studyPlots } from './chart-study-plots'
import { style, updateLastPriceMark } from './chart-theme'
import { chartPanes } from './chart-panes'
import { captureScrollAnchor, isViewportAtTail, restoreViewportScroll } from './chart-scroll'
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
  let restoring = false
  let lastWidth = node.clientWidth
  let lastHeight = node.clientHeight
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
    const next = !bars.length || chart.getVisibleRange().to >= bars.length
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
    if (!restoring) {
      syncHover()
      syncAtLatest()
    }
  })
  node.addEventListener('mouseleave', clearCrosshair)
  const resize = new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = node
    if (!width || !height || (width === lastWidth && height === lastHeight)) {
      return
    }
    const widthChanged = width !== lastWidth
    lastWidth = width
    lastHeight = height
    const atTail = isViewportAtTail(chart, bars.length)
    chart.resize()
    if (widthChanged && atTail && chart.getBarSpace().bar === fittedSpace) {
      fittedSpace = balancedBarSpace(width, bars.length, projection, !!line)
      chart.setBarSpace(fittedSpace)
    }
    panes.measure()
    syncAtLatest()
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
      const anchor = captureScrollAnchor(chart, bars)
      const format = line !== nextLine
      const timeframe = tf !== data.tf
      const nextDir = headlineDirection(data)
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
      if (format || switching) {
        line = nextLine
        lastDirection = nextDir
        chart.setLayoutOptions({ barSpaceLimit: { max: line ? 1024 : 50 } })
        style(chart, node, series, barColor, lastDirection)
      } else if (lastDirection !== nextDir) {
        lastDirection = nextDir
        updateLastPriceMark(chart, node, lastDirection)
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
      const lead = data.studyValues ? 0 : Math.max(0, ...nextStudies.map(studyLead))
      const projected = projection !== lead
      projection = lead
      restoring = true
      try {
        if (symbolChanged) {
          chart.setSymbol({ ticker: data.objectRef.id, pricePrecision: precision })
        }
        if (timeframe) {
          tf = data.tf
          chart.setPeriod({ type: PERIOD_TYPES[tf], span: Number.parseInt(tf, 10) })
        } else if (!symbolChanged && change !== 'same') {
          offset = pushOrResetBars(chart, bars, change, roll, push, offset)
        }
        restoreViewportScroll({
          chart,
          anchor,
          display,
          timeframe,
          format,
          symbolChanged,
          resetScroll:
            symbol?.ticker === data.objectRef.id && (change === 'reset' || symbolChanged),
          projected,
          fitTail,
          onRangeClamped: callbacks.onRangeClamped,
          tf: data.tf
        })
      } finally {
        restoring = false
      }
      studies = nextStudies
      plots.update(studies, symbolChanged, layout.leftAxis, data.bars)
      panes.update(studies, layout)
      syncHover()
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
        const p = chart.getSize(paneId, 'main')
        if (!p || x < p.left || x >= p.left + p.width || y < p.top || y >= p.top + p.height) {
          continue
        }
        const pts = chart.convertFromPixel([{ x: x - p.left }], {
          paneId,
          yAxisId: panes.axisId(paneId),
          absolute: true
        })
        const i = (Array.isArray(pts) ? pts[0] : pts)?.dataIndex
        if (i != null) {
          return bars[Math.max(0, Math.min(bars.length - 1, i))]?.timestamp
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
