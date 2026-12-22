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
  Drawing
} from '../../../../shared/rpc-contract/chart-params'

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
  if (previous.revision === next.revision && n === next.bars.length) {
    return 'same'
  }
  const from = chartTailStart(previous, next)
  if (
    from !== undefined &&
    n <= next.bars.length &&
    (from === n ||
      (from === n - 1 && previous.bars[from]?.timestamp === next.bars[from]?.timestamp))
  ) {
    return from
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
