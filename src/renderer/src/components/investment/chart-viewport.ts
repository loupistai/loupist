import { chartTailStart, type ChartView } from '../../../../shared/chart'
import type {
  PlotDef,
  PlotRow,
  StudyInstance,
  StudyPlotStyle
} from '../../../../shared/chart-compute/model'
import type { Translate } from '@/i18n/use-translate'
import type {
  ChartBar,
  ChartCommand,
  ChartLayout,
  Drawing,
  Timeframe
} from '../../../../shared/rpc-contract/chart-params'
import type { Chart, KLineData, PeriodType } from 'klinecharts'

export function pushOrResetBars(
  chart: Chart,
  bars: ChartBar[],
  change: BarChange,
  roll: ChartView['roll'],
  push: ((bar: KLineData) => void) | undefined,
  offset: number
): number {
  if (typeof change === 'number' && push) {
    for (let i = change; i < bars.length; i++) {
      push(toCandle(bars[i], i + offset))
    }
    return offset
  }
  if (
    roll &&
    push &&
    roll.from > 0 &&
    chart.getDataList().length === roll.drop + roll.from + 1 &&
    chart.getDataList()[roll.drop]?.timestamp === bars[0].timestamp &&
    chart.getDataList().at(-1)?.timestamp === bars[roll.from]?.timestamp
  ) {
    const list = chart.getDataList()
    list.splice(0, roll.drop)
    const nextOffset = offset + roll.drop
    if (roll.first) {
      list[0] = toCandle(bars[0], nextOffset)
    }
    for (let i = roll.from; i < bars.length; i++) {
      push(toCandle(bars[i], nextOffset + i))
    }
    if (
      chart.getDataList().length === bars.length &&
      chart.getDataList()[0]?.timestamp === bars[0].timestamp
    ) {
      return nextOffset
    }
  }
  chart.resetData()
  return 0
}

export const PERIOD_TYPES: Record<Timeframe, PeriodType> = {
  '1m': 'minute',
  '5m': 'minute',
  '15m': 'minute',
  '1H': 'hour',
  '4H': 'hour',
  '1D': 'day',
  '1W': 'week',
  '1M': 'month'
}

export function toCandle(bar: ChartBar, studyIndex: number): KLineData {
  const { timestamp, open, high, low, close, volume } = bar
  // KLineChart requires OHLC even for a close-only area. Never persist these display fallbacks.
  return {
    timestamp,
    studyIndex,
    open: open ?? close,
    high: high ?? close,
    low: low ?? close,
    close,
    volume: volume ?? undefined
  }
}

export function rangeBarSpace(
  bars: ChartBar[],
  fromMs: number,
  toMs: number,
  nodeWidth: number,
  projection: number,
  line: boolean
) {
  let start = 0
  while (start < bars.length - 1 && bars[start].timestamp < fromMs) {
    start++
  }
  let end = bars.length - 1
  while (end > start && bars[end].timestamp > toMs) {
    end--
  }
  const span = Math.max(1, end - start + 1)
  const width = Math.max(120, nodeWidth - 96)
  const space = Math.max(1.2, Math.min(line ? 1024 : 50, width / (span + projection + 1)))
  return {
    space,
    offsetRight: Math.max(line ? 16 : 52, projection ? (projection + 1) * space : 0)
  }
}

export type ViewportRow = PlotRow | undefined
export type StudyValues = Record<string, ViewportRow[]>
export type PaneBounds = { left: number; top: number; width: number; height: number }
export type Anchor = Drawing['points'][number]
export type BarChange = 'same' | 'reset' | number
export type Magnet = 'normal' | 'weak_magnet' | 'strong_magnet'
export type Tool = 'pan' | 'select' | Drawing['kind']
export type ChartGestures = {
  select: (id?: string) => void
  hoverAgent: (id?: string) => void
  commit: (command: ChartCommand, rollback?: () => void) => void
  reset: () => void
  resize: (panes: NonNullable<ChartLayout['panes']>, rollback: () => void) => void
}
export type ChartMarks = {
  data: ChartView
  tool: Tool
  magnet: Magnet
  note: string
  t: Translate
  pinned: boolean
  range?: [number, number]
}
export type ChartRangeId = '1M' | '3M' | '6M' | 'YTD' | '1Y' | 'All'
export const CHART_RANGES: readonly ChartRangeId[] = ['1M', '3M', '6M', 'YTD', '1Y', 'All']
export type HeadlineDirection = 'up' | 'down' | 'flat'

export function rangeBounds(bars: ChartBar[], range: ChartRangeId): [number, number] | undefined {
  if (!bars.length) {
    return undefined
  }
  const end = bars.at(-1)!.timestamp
  if (range === 'All') {
    return [bars[0].timestamp, end]
  }
  const lastDate = new Date(end)
  const day = 86_400_000
  let from = end
  if (range === '1M') {
    from = end - 30 * day
  } else if (range === '3M') {
    from = end - 90 * day
  } else if (range === '6M') {
    from = end - 180 * day
  } else if (range === 'YTD') {
    from = Date.UTC(lastDate.getUTCFullYear(), 0, 1)
  } else {
    from = end - 365 * day
  }
  return [Math.max(bars[0].timestamp, from), end]
}

export function balancedBarSpace(
  nodeWidth: number,
  barCount: number,
  projection: number,
  line: boolean
): number {
  const width = Math.max(120, nodeWidth - 96)
  const maxMargin = nodeWidth / 3
  const count = Math.max(1, barCount)
  if (line) {
    const spacing = Math.max(width / (count + projection), (width - maxMargin) / count)
    return Math.max(8, Math.min(1024, spacing))
  }
  const target = Math.min(Math.max(count, 24), 100)
  return Math.max(6, Math.min(22, width / (target + projection + 1)))
}

export function headlineDirection(view: ChartView): HeadlineDirection | undefined {
  const change = view.headline?.changePercent
  if (change === undefined || !Number.isFinite(change)) {
    return undefined
  }
  return change > 0 ? 'up' : change < 0 ? 'down' : 'flat'
}

export type ChartViewportAdapter = {
  visible: (value: boolean) => void
  update: (
    view: ChartView,
    change: BarChange,
    layout: ChartLayout,
    studies: StudyInstance[],
    display: ChartBar[]
  ) => void
  setValues: (values: StudyValues, pending?: boolean, changed?: StudyValues) => void
  paint: (marks: ChartMarks) => void
  timestamp: (x: number, y: number) => number | undefined
  zoomToRange: (fromMs: number, toMs: number) => void
  scrollToLatest: () => void
  destroy: () => void
}

const keys = new WeakMap<StudyInstance, string[]>()
export function studyKey(study: StudyInstance, includeStyles = false) {
  const values = keys.get(study) ?? []
  const index = Number(includeStyles)
  if (values[index]) {
    return values[index]
  }
  const { origin, params, styles } = study
  keys.set(study, values)
  const formula = origin.kind === 'script' ? origin.versionHash : origin
  return (values[index] = JSON.stringify([formula, params, includeStyles ? styles : null]))
}

function sameBar(a: ChartBar, b: ChartBar): boolean {
  return (
    a.timestamp === b.timestamp &&
    (a.open ?? null) === (b.open ?? null) &&
    (a.high ?? null) === (b.high ?? null) &&
    (a.low ?? null) === (b.low ?? null) &&
    a.close === b.close &&
    (a.volume ?? null) === (b.volume ?? null)
  )
}

export function barChange(previous: ChartView | undefined, next: ChartView): BarChange {
  if (
    !previous ||
    previous.objectRef.id !== next.objectRef.id ||
    previous.tf !== next.tf ||
    previous.resolution !== next.resolution ||
    previous.source !== next.source ||
    previous.bars[0]?.timestamp !== next.bars[0]?.timestamp
  ) {
    return 'reset'
  }
  const n = previous.bars.length
  if (
    previous.bars === next.bars ||
    (previous.revision === next.revision && n === next.bars.length)
  ) {
    return 'same'
  }
  const from = chartTailStart(previous, next)
  if (
    from !== undefined &&
    n <= next.bars.length &&
    (from === n ||
      (from === n - 1 && previous.bars[from]?.timestamp === next.bars[from]?.timestamp))
  ) {
    return from === n && next.bars.length === n ? 'same' : from
  }
  if (n > 0 && next.bars.length >= n) {
    for (let i = n - 2; i >= 0; i--) {
      if (!sameBar(previous.bars[i], next.bars[i])) {
        return 'reset'
      }
    }
    if (sameBar(previous.bars[n - 1], next.bars[n - 1])) {
      return next.bars.length === n ? 'same' : n
    }
    if (previous.bars[n - 1].timestamp === next.bars[n - 1].timestamp) {
      return n - 1
    }
  }
  return 'reset'
}

export function studyColor(color: string) {
  return color.startsWith('#') ? color : `var(--${color})`
}

export function plotDown(plot: PlotDef, row: PlotRow, bar?: ChartBar) {
  return (
    (plot.coloring === 'volume' && bar?.open != null && bar.close < bar.open) ||
    (plot.coloring === 'macd' && row[plot.key] < 0) ||
    (plot.coloring === 'cloud' && plot.from && plot.to && row[plot.from] < row[plot.to])
  )
}

export function packedColor(value: number | undefined) {
  return value === undefined ? undefined : `#${(value >>> 0).toString(16).padStart(8, '0')}`
}

export function plotColor(
  plot: PlotDef,
  style: StudyPlotStyle,
  row: PlotRow,
  bar?: ChartBar,
  override?: string
) {
  const tint = override ? undefined : packedColor(row[`${plot.key}$color`])
  return (
    tint ??
    studyColor((plotDown(plot, row, bar) && style.downColor) || style.color || plot.style.color)
  )
}
