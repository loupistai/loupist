import {
  averageTypes,
  type IndicatorSpec,
  type InputDef,
  type PlotDef,
  type StudyPlotStyle
} from './model'

export const blue = 'chart-2'
export const amber = 'status-warning'
export const green = 'status-success'
export const red = 'destructive'
export const muted = 'muted-foreground'
export const averages = ['SMA', 'EMA', 'WMA', 'RMA']
export const ribbonMethods = [...averages, 'HMA', 'DEMA', 'TEMA', 'LSMA']
const prices = ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'volume']

export function length(value: number, key = 'length', label = 'Length', min = 1): InputDef {
  return { key, label, type: 'int', default: value, min, max: 2000, step: 1 }
}
export function factor(
  value: number,
  key = 'multiplier',
  label = 'Multiplier',
  step = 0.1
): InputDef {
  return { key, label, type: 'float', default: value, min: 0.001, max: 100, step }
}
export function choice(
  key: string,
  label: string,
  options: string[],
  value = options[0]
): InputDef {
  return { key, label, type: 'string', options, default: value }
}
export function source(value = 'close'): InputDef {
  return { key: 'source', label: 'Source', type: 'source', options: prices, default: value }
}
export const offset: InputDef = {
  key: 'offset',
  label: 'Offset',
  type: 'int',
  default: 0,
  min: -500,
  max: 500,
  step: 1
}
export const seed = choice('seed', 'EMA seed', ['First value', 'SMA'])
export const smooth = length(0, 'smoothing', 'Smoothing length (0 off)', 0)
export const averageMethod = choice('method', 'Method', [...averageTypes])
export const method = choice('method', 'Smoothing', averages)
const mult = factor(2, 'multiplier', 'Standard deviations')
export const bands = [length(20), mult, source(), choice('basis', 'Basis', ['SMA', 'EMA'])]
export const stoch = (k: number) => [
  length(14),
  length(k, 'smoothK', 'K smoothing'),
  length(3, 'smoothD', 'D smoothing')
]
export function line(
  key: string,
  label: string,
  color = blue,
  style: StudyPlotStyle = {}
): PlotDef {
  return { key, label, kind: 'plot', style: { color, ...style } }
}
export function hline(key: string, level: number): PlotDef {
  return {
    key,
    label: String(level),
    kind: 'hline',
    level,
    style: { color: muted, lineStyle: 'dashed', lineWidth: 1 }
  }
}
export function fill(key: string, from: string, to: string, color = blue, label = 'Fill'): PlotDef {
  return { key, label, kind: 'fill', from, to, style: { color, opacity: 0.1 } }
}
export function bars(key: string, label: string, coloring: 'macd' | 'volume'): PlotDef {
  return {
    ...line(key, label, green, { downColor: red, plotStyle: 'columns', opacity: 0.8 }),
    coloring
  }
}
export const range = (top = 80, bottom = 20) => [hline('upper', top), hline('lower', bottom)]
export const zero = hline('zero', 0)
export const channel = [
  line('basis', 'Basis', amber),
  line('upper', 'Upper'),
  line('lower', 'Lower'),
  fill('fill', 'upper', 'lower')
]
export const kd = [line('k', '%K'), line('d', '%D', amber)]
export const extras = [
  length(0, 'length2', 'Length 2 (0 off)', 0),
  length(0, 'length3', 'Length 3 (0 off)', 0)
]
export const candle = { candles: true }
export const volume = { volume: true }
export function study(
  category: IndicatorSpec['category'],
  type: IndicatorSpec['type'],
  name: string,
  inputs: InputDef[],
  plots: PlotDef[],
  options: Pick<IndicatorSpec, 'aliases' | 'volume' | 'candles'> = {}
): IndicatorSpec {
  return { type, name, category, overlay: category === 'trend', inputs, plots, ...options }
}

export const fastSlow = (fast: number, slow: number) => [
  length(fast, 'fast', 'Fast length'),
  length(slow, 'slow', 'Slow length')
]
