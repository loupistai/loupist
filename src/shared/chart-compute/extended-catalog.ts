import type { IndicatorSpec } from './model'
import {
  study,
  fastSlow,
  length,
  source,
  factor,
  candle,
  volume,
  line,
  zero,
  range,
  bars,
  green,
  red,
  amber,
  blue
} from './spec'

const signal = (n: number) => length(n, 'signal', 'Signal length')
const pair = (key: string, label: string) => [
  line(key, label),
  line('signal', 'Signal', amber),
  zero
]
const ohlcv = { ...candle, ...volume }
const deviation = factor(2, 'multiplier', 'Standard deviations')
export const extendedCatalog: IndicatorSpec[] = [
  study(
    'momentum',
    'AROON',
    'Aroon',
    [length(14)],
    [line('up', 'Aroon Up', green), line('down', 'Aroon Down', red), ...range(70, 30)],
    candle
  ),
  study(
    'momentum',
    'AROON_OSC',
    'Aroon Oscillator',
    [length(14)],
    [line('osc', 'AROON OSC'), zero],
    candle
  ),
  study(
    'momentum',
    'TRIX',
    'Triple Exponential Oscillator',
    [length(18), source(), signal(9)],
    pair('trix', 'TRIX')
  ),
  study(
    'momentum',
    'AO',
    'Awesome Oscillator',
    fastSlow(5, 34),
    [bars('ao', 'AO', 'macd'), zero],
    candle
  ),
  study(
    'momentum',
    'UO',
    'Ultimate Oscillator',
    [
      length(7, 'length1', 'Length 1'),
      length(14, 'length2', 'Length 2'),
      length(28, 'length3', 'Length 3')
    ],
    [line('uo', 'UO'), ...range(70, 30)],
    candle
  ),
  study('momentum', 'MOM', 'Momentum', [length(10), source()], [line('mom', 'MOM'), zero]),
  study(
    'momentum',
    'CMO',
    'Chande Momentum Oscillator',
    [length(9), source()],
    [line('cmo', 'CMO'), ...range(50, -50), zero]
  ),
  study(
    'momentum',
    'DPO',
    'Detrended Price Oscillator',
    [length(20), source()],
    [line('dpo', 'DPO'), zero]
  ),
  study(
    'momentum',
    'TSI',
    'True Strength Index',
    [...fastSlow(13, 25), signal(13), source()],
    pair('tsi', 'TSI')
  ),
  study(
    'momentum',
    'FISHER',
    'Fisher Transform',
    [length(9), source('hl2')],
    pair('fisher', 'Fisher')
  ),
  study(
    'momentum',
    'COPPOCK',
    'Coppock Curve',
    [...fastSlow(11, 14), length(10), source()],
    [line('coppock', 'Coppock'), zero]
  ),
  study('momentum', 'BOP', 'Balance of Power', [], [bars('bop', 'BOP', 'macd'), zero], candle),
  study(
    'momentum',
    'VORTEX',
    'Vortex Indicator',
    [length(14)],
    [line('plus', 'VI+', green), line('minus', 'VI−', red)],
    candle
  ),
  study(
    'momentum',
    'KST',
    'Know Sure Thing',
    [
      ...[10, 15, 20, 30].flatMap((n, i) => [
        length(n, `roc${i + 1}`, `ROC ${i + 1}`),
        length(i === 3 ? 15 : 10, `length${i + 1}`, `Length ${i + 1}`)
      ]),
      signal(9),
      source()
    ],
    pair('kst', 'KST')
  ),
  study(
    'momentum',
    'ELDER_RAY',
    'Elder Ray Index',
    [length(13)],
    [line('bull', 'Bull Power', green), line('bear', 'Bear Power', red), zero],
    candle
  ),
  study('momentum', 'RVI', 'Relative Vigor Index', [length(10)], pair('rvi', 'RVI'), candle),
  study('volume', 'ADL', 'Accumulation/Distribution Line', [], [line('adl', 'ADL')], ohlcv),
  study(
    'volume',
    'CHAIKIN_OSC',
    'Chaikin Oscillator',
    fastSlow(3, 10),
    [line('osc', 'CHO'), zero],
    ohlcv
  ),
  study(
    'volume',
    'FORCE_INDEX',
    'Elder Force Index',
    [length(13), source()],
    [line('force', 'EFI'), zero],
    volume
  ),
  study('volume', 'EOM', 'Ease of Movement', [length(14)], [line('eom', 'EOM'), zero], ohlcv),
  study('volume', 'PVT', 'Price Volume Trend', [], [line('pvt', 'PVT')], volume),
  study('volume', 'NVI', 'Negative Volume Index', [], [line('nvi', 'NVI')], volume),
  study('volume', 'PVI', 'Positive Volume Index', [], [line('pvi', 'PVI')], volume),
  study(
    'volume',
    'KLINGER',
    'Klinger Oscillator',
    [...fastSlow(34, 55), signal(13)],
    pair('klinger', 'KVO'),
    ohlcv
  ),
  study(
    'volume',
    'VOL_OSC',
    'Volume Oscillator',
    fastSlow(5, 10),
    [line('osc', 'VO'), zero],
    volume
  ),
  study('volume', 'RVOL', 'Relative Volume', [length(10)], [line('rvol', 'RVOL')], volume),
  study(
    'volatility',
    'HV',
    'Historical Volatility',
    [length(10), length(252, 'annualization', 'Periods per year'), source()],
    [line('hv', 'HV')]
  ),
  study(
    'volatility',
    'CHOP',
    'Choppiness Index',
    [length(14, 'length', 'Length', 2)],
    [line('chop', 'CHOP'), ...range(61.8, 38.2)],
    candle
  ),
  study(
    'volatility',
    'NATR',
    'Normalized Average True Range',
    [length(14)],
    [line('natr', 'NATR')],
    candle
  ),
  study(
    'volatility',
    'STDDEV',
    'Standard Deviation',
    [length(20), source()],
    [line('stddev', 'σ')]
  ),
  study(
    'volatility',
    'MASS_INDEX',
    'Mass Index',
    [length(25), length(9, 'smoothing', 'EMA length')],
    [line('mass', 'MI')],
    candle
  ),
  study('volatility', 'ULCER', 'Ulcer Index', [length(14), source()], [line('ulcer', 'UI')]),
  study(
    'volatility',
    'CHAIKIN_VOL',
    'Chaikin Volatility',
    [length(10), length(10, 'smoothing', 'EMA length')],
    [line('volatility', 'CHV'), zero],
    candle
  ),
  study(
    'volatility',
    'SQUEEZE',
    'Squeeze Momentum',
    [length(20), deviation, factor(1.5, 'kc', 'KC multiplier')],
    [
      bars('momentum', 'MOM', 'macd'),
      line('squeeze', 'BB < KC', blue, { plotStyle: 'circles', lineWidth: 3 }),
      zero
    ],
    candle
  )
]
