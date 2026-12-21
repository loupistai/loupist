import type { ScriptOrigin } from '../chart-script/contracts'
import type { Timeframe } from '../rpc-contract/chart-params'

const oscillatorTypes = [
  'AROON',
  'AROON_OSC',
  'TRIX',
  'AO',
  'UO',
  'MOM',
  'CMO',
  'DPO',
  'TSI',
  'FISHER',
  'COPPOCK',
  'BOP',
  'VORTEX',
  'KST',
  'ELDER_RAY',
  'RVI'
] as const
export type OscillatorType = (typeof oscillatorTypes)[number]
const volumeStudyTypes = [
  'ADL',
  'CHAIKIN_OSC',
  'FORCE_INDEX',
  'EOM',
  'PVT',
  'NVI',
  'PVI',
  'KLINGER',
  'VOL_OSC',
  'RVOL'
] as const
export type VolumeStudyType = (typeof volumeStudyTypes)[number]
const volatilityTypes = [
  'HV',
  'CHOP',
  'NATR',
  'STDDEV',
  'MASS_INDEX',
  'ULCER',
  'CHAIKIN_VOL',
  'SQUEEZE'
] as const
export type VolatilityType = (typeof volatilityTypes)[number]

export const builtinStudies = [
  'SMA',
  'EMA',
  'WMA',
  'HMA',
  'MA_RIBBON',
  'VWAP',
  'BB',
  'KC',
  'DC',
  'SUPERTREND',
  'PSAR',
  'ICHIMOKU',
  'VOL',
  'OBV',
  'CMF',
  'MFI',
  'RSI',
  'MACD',
  'STOCH',
  'STOCH_RSI',
  'KDJ',
  'CCI',
  'ROC',
  'WILLR',
  'ATR',
  'ADX',
  'BBW',
  'DEMA',
  'TEMA',
  'SMMA',
  'VWMA',
  'ALMA',
  'KAMA',
  'LSMA',
  'MCGINLEY',
  'ENVELOPES',
  'LINREG_CHANNEL',
  'PIVOT_POINTS',
  'ALLIGATOR',
  'ZIGZAG',
  'PRICE_CHANNEL',
  ...oscillatorTypes,
  ...volumeStudyTypes,
  ...volatilityTypes
] as const
export type BuiltinStudyType = (typeof builtinStudies)[number]
export const averageTypes = [
  'SMA',
  'EMA',
  'WMA',
  'HMA',
  'DEMA',
  'TEMA',
  'SMMA',
  'VWMA',
  'LSMA',
  'ALMA',
  'KAMA',
  'MCGINLEY'
] as const satisfies readonly BuiltinStudyType[]
export type AverageType = (typeof averageTypes)[number]
export function averageType(type: string) {
  return averageTypes.find((value) => value === type)
}
export type StudyOrigin = ScriptOrigin | { kind: 'builtin'; type: BuiltinStudyType; version: 1 }
export type StudyValue = string | number | boolean

export const studyColors = [
  'chart-2',
  'status-warning',
  'status-success',
  'destructive',
  'chart-1',
  'chart-3',
  'chart-4',
  'chart-5',
  'muted-foreground',
  'foreground'
] as const
export const plotStyles = [
  'line',
  'stepline',
  'histogram',
  'columns',
  'area',
  'circles',
  'cross'
] as const
export type StudyPlotStyle = {
  color?: string
  downColor?: string
  lineWidth?: number
  lineStyle?: 'solid' | 'dashed' | 'dotted'
  plotStyle?: (typeof plotStyles)[number]
  opacity?: number
  visible?: boolean
}
export type StudyInstance = {
  id: string
  origin: StudyOrigin
  paneId: string
  label?: string
  params: Record<string, StudyValue>
  styles: Record<string, StudyPlotStyle>
  visible: boolean
  timeframes?: Timeframe[]
  author: 'user' | 'agent' | 'legacy'
  adoptedByUser: boolean
}
export type StudyPatch = Partial<
  Pick<StudyInstance, 'params' | 'styles' | 'label' | 'visible' | 'timeframes'> & {
    replaceStyles: boolean
  }
>
export type InputDef = {
  key: string
  label: string
  type: 'int' | 'float' | 'bool' | 'string' | 'source' | 'color'
  group?: string
  tooltip?: string
  default: StudyValue
  min?: number
  max?: number
  step?: number
  options?: readonly string[]
}
export type PlotDef = {
  key: string
  label: string
  kind: 'plot' | 'hline' | 'fill' | 'shape' | 'char' | 'background' | 'bar' | 'signal'
  shape?:
    | 'circle'
    | 'cross'
    | 'triangleup'
    | 'triangledown'
    | 'square'
    | 'arrowup'
    | 'arrowdown'
    | 'diamond'
  location?: 'abovebar' | 'belowbar' | 'top' | 'bottom' | 'absolute'
  char?: string
  style: StudyPlotStyle & { color: string }
  level?: number
  from?: string
  to?: string
  coloring?: 'volume' | 'macd' | 'cloud'
}
export type IndicatorSpec = {
  type: BuiltinStudyType
  name: string
  aliases?: string[]
  category: 'trend' | 'volume' | 'momentum' | 'volatility'
  overlay: boolean
  candles?: boolean
  volume?: boolean
  inputs: InputDef[]
  plots: PlotDef[]
}
export type PlotRow = Record<string, number>
