import { LoupistDomainError } from '../loupist/domain-error'
import { levelCatalog } from './level-catalog'
import { extendedCatalog } from './extended-catalog'
import type { IndicatorSpec, PlotDef, StudyInstance } from './model'
import {
  blue,
  amber,
  green,
  red,
  muted,
  ribbonMethods,
  averages,
  length,
  factor,
  choice,
  source,
  offset,
  seed,
  smooth,
  method,
  bands,
  stoch,
  line,
  hline,
  fill,
  bars,
  range,
  zero,
  channel,
  kd,
  extras,
  candle,
  volume,
  study
} from './spec'
export const catalog: IndicatorSpec[] = [
  study(
    'trend',
    'SMA',
    'Simple Moving Average',
    [length(20), source(), offset],
    [line('sma', 'SMA')]
  ),
  study(
    'trend',
    'EMA',
    'Exponential Moving Average',
    [length(20), source(), offset, ...extras, seed],
    [line('ema', 'EMA'), line('ema2', 'EMA 2', amber), line('ema3', 'EMA 3', green)]
  ),
  study(
    'trend',
    'WMA',
    'Weighted Moving Average',
    [length(20), source(), offset],
    [line('wma', 'WMA')]
  ),
  study('trend', 'HMA', 'Hull Moving Average', [length(9), source(), offset], [line('hma', 'HMA')]),
  study(
    'trend',
    'MA_RIBBON',
    'Moving Average Ribbon',
    [
      source(),
      offset,
      ...[5, 10, 30, 60].flatMap((n, i) => [
        length(n, `length${i + 1}`, `Length ${i + 1}`),
        choice(`method${i + 1}`, `Average ${i + 1}`, ribbonMethods)
      ])
    ],
    [blue, amber, green, red].map((c, i) => line(`ma${i + 1}`, `MA ${i + 1}`, c)),
    { aliases: ['MA'] }
  ),
  study(
    'trend',
    'VWAP',
    'Volume Weighted Average Price',
    [
      source('hlc3'),
      choice('anchor', 'Anchor (UTC)', ['Session', 'Week', 'Month']),
      { ...length(1, 'bands', 'Deviation bands', 0), max: 3 }
    ],
    [
      line('vwap', 'VWAP'),
      ...[1, 2, 3].flatMap((i) => [
        line(`upper${i}`, `+${i}σ`, green),
        line(`lower${i}`, `−${i}σ`, green),
        fill(`fill${i}`, `upper${i}`, `lower${i}`, green, `Fill ${i}`)
      ])
    ],
    volume
  ),
  study('trend', 'BB', 'Bollinger Bands', bands, channel, { aliases: ['BOLL'] }),
  study(
    'trend',
    'KC',
    'Keltner Channels',
    [length(20), factor(1.5), length(10, 'atrLength', 'ATR length'), source()],
    channel,
    candle
  ),
  study('trend', 'DC', 'Donchian Channels', [length(20), offset], channel, {
    ...candle,
    aliases: ['DONCHIAN']
  }),
  study(
    'trend',
    'SUPERTREND',
    'Supertrend',
    [length(10, 'atrLength', 'ATR length'), factor(3, 'factor', 'Factor')],
    [
      line('up', 'Uptrend', green),
      line('down', 'Downtrend', red),
      line('middle', 'Body midpoint', muted, { visible: false }),
      fill('upFill', 'up', 'middle', green, 'Uptrend fill'),
      fill('downFill', 'down', 'middle', red, 'Downtrend fill')
    ],
    candle
  ),
  study(
    'trend',
    'PSAR',
    'Parabolic SAR',
    [
      factor(0.02, 'start', 'Start', 0.01),
      factor(0.02, 'increment', 'Increment', 0.01),
      factor(0.2, 'maximum', 'Maximum', 0.01)
    ],
    [line('sar', 'SAR', blue, { plotStyle: 'circles' })],
    { ...candle, aliases: ['SAR'] }
  ),
  study(
    'trend',
    'ICHIMOKU',
    'Ichimoku Cloud',
    [
      length(9, 'conversion', 'Conversion length'),
      length(26, 'base', 'Base length'),
      length(52, 'spanB', 'Leading span B length'),
      length(26, 'displacement', 'Displacement')
    ],
    [
      line('conversion', 'Conversion'),
      line('base', 'Base', red),
      line('lagging', 'Lagging', green),
      line('spanA', 'Leading span A', green),
      line('spanB', 'Leading span B', red),
      {
        ...fill('cloud', 'spanA', 'spanB', green, 'Cloud'),
        coloring: 'cloud',
        style: { color: green, downColor: red, opacity: 0.15 }
      }
    ],
    candle
  ),

  study(
    'volume',
    'VOL',
    'Volume',
    [length(20, 'length', 'MA length (0 off)', 0), ...extras],
    [
      bars('volume', 'Volume', 'volume'),
      line('ma1', 'MA 1'),
      line('ma2', 'MA 2', amber),
      line('ma3', 'MA 3', green)
    ],
    volume
  ),
  study(
    'volume',
    'OBV',
    'On Balance Volume',
    [smooth, method],
    [line('obv', 'OBV'), line('signal', 'Signal', amber)],
    volume
  ),
  study('volume', 'CMF', 'Chaikin Money Flow', [length(20)], [line('cmf', 'CMF'), zero], {
    ...volume,
    ...candle
  }),
  study(
    'volume',
    'MFI',
    'Money Flow Index',
    [length(14), source('hlc3')],
    [line('mfi', 'MFI'), ...range()],
    volume
  ),

  study(
    'momentum',
    'RSI',
    'Relative Strength Index',
    [length(14), source(), smooth, method],
    [
      line('rsi', 'RSI'),
      line('signal', 'Signal', amber),
      ...range(70, 30),
      hline('middle', 50),
      fill('fill', 'upper', 'lower')
    ]
  ),
  study(
    'momentum',
    'MACD',
    'Moving Average Convergence Divergence',
    [
      length(12, 'fast', 'Fast length'),
      length(26, 'slow', 'Slow length'),
      length(9, 'signal', 'Signal length'),
      source(),
      seed,
      { key: 'doubleHistogram', label: 'Double histogram', type: 'bool', default: false }
    ],
    [
      bars('histogram', 'Histogram', 'macd'),
      line('macd', 'MACD'),
      line('signal', 'Signal', amber),
      zero
    ]
  ),
  study('momentum', 'STOCH', 'Stochastic', stoch(1), [...kd, ...range()], candle),
  study(
    'momentum',
    'STOCH_RSI',
    'Stochastic RSI',
    [length(14, 'rsiLength', 'RSI length'), ...stoch(3), source()],
    [...kd, ...range()],
    { aliases: ['STOCHRSI'] }
  ),
  study(
    'momentum',
    'KDJ',
    'KDJ',
    [length(9), length(3, 'smoothK', 'K smoothing'), length(3, 'smoothD', 'D smoothing')],
    [...kd, line('j', 'J', green)],
    candle
  ),
  study(
    'momentum',
    'CCI',
    'Commodity Channel Index',
    [length(20), source('hlc3')],
    [line('cci', 'CCI'), ...range(100, -100), zero]
  ),
  study('momentum', 'ROC', 'Rate of Change', [length(9), source()], [line('roc', 'ROC'), zero]),
  study(
    'momentum',
    'WILLR',
    'Williams %R',
    [length(14)],
    [line('willr', '%R'), ...range(-20, -80)],
    { ...candle, aliases: ['WR'] }
  ),

  study(
    'volatility',
    'ATR',
    'Average True Range',
    [length(14), choice('method', 'Smoothing', averages, 'RMA')],
    [line('atr', 'ATR', red)],
    candle
  ),
  study(
    'volatility',
    'ADX',
    'Average Directional Index',
    [length(14, 'length', 'DI length'), length(14, 'smoothing', 'ADX smoothing')],
    [line('adx', 'ADX'), line('plusDI', '+DI', green), line('minusDI', '−DI', red)],
    { ...candle, aliases: ['DMI'] }
  ),
  study('volatility', 'BBW', 'Bollinger Band Width', bands, [line('bbw', 'BBW')]),
  ...levelCatalog,
  ...extendedCatalog
]

export function studySpec(type: string): IndicatorSpec {
  const key = type.toUpperCase()
  const spec = catalog.find((s) => s.type === key || s.aliases?.includes(key))
  if (!spec) {
    throw new LoupistDomainError('Invalid study: unknown type')
  }
  return spec
}

export function plotStyle(instance: StudyInstance, plot: PlotDef) {
  return {
    plotStyle: 'line' as const,
    lineStyle: 'solid' as const,
    lineWidth: 2,
    visible: true,
    opacity: 1,
    ...plot.style,
    ...instance.styles[plot.key]
  }
}
