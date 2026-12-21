import type { IndicatorSpec } from './model'
import {
  study,
  fastSlow,
  length,
  source,
  offset,
  factor,
  choice,
  channel,
  candle,
  volume,
  line,
  green,
  red,
  amber,
  ribbonMethods
} from './spec'

const percent = (n: number) => factor(n, 'percent', 'Percent')

const deviation = factor(2, 'multiplier', 'Standard deviations')
const ma = (
  type: IndicatorSpec['type'],
  name: string,
  n = 20,
  extra: IndicatorSpec['inputs'] = [],
  options: Pick<IndicatorSpec, 'aliases' | 'volume'> = {}
) =>
  study(
    'trend',
    type,
    name,
    [length(n), source(), ...extra, offset],
    [line(type.toLowerCase(), type)],
    options
  )

export const levelCatalog: IndicatorSpec[] = [
  ma('DEMA', 'Double Exponential Moving Average'),
  ma('TEMA', 'Triple Exponential Moving Average'),
  ma('SMMA', 'Smoothed Moving Average', 20, [], { aliases: ['RMA'] }),
  ma('VWMA', 'Volume Weighted Moving Average', 20, [], volume),
  ma('ALMA', 'Arnaud Legoux Moving Average', 9, [
    { ...factor(0.85, 'center', 'Weight center', 0.01), min: 0, max: 1 },
    factor(6, 'sigma', 'Sigma')
  ]),
  ma('KAMA', 'Kaufman Adaptive Moving Average', 10, fastSlow(2, 30)),
  ma('LSMA', 'Least Squares Moving Average', 25, [], { aliases: ['LINREG'] }),
  ma('MCGINLEY', 'McGinley Dynamic', 14),
  study(
    'trend',
    'ENVELOPES',
    'Moving Average Envelopes',
    [length(20), source(), choice('method', 'Smoothing', ribbonMethods), percent(2.5), offset],
    channel
  ),
  study(
    'trend',
    'LINREG_CHANNEL',
    'Linear Regression Channel',
    [length(100), source(), deviation, offset],
    channel
  ),
  study(
    'trend',
    'PIVOT_POINTS',
    'Pivot Points',
    [
      choice('method', 'Method', ['Standard', 'Fibonacci', 'Camarilla', 'Woodie']),
      choice('anchor', 'Anchor (UTC)', ['Session', 'Week', 'Month'])
    ],
    [
      line('pivot', 'P', amber, { plotStyle: 'stepline' }),
      ...[1, 2, 3, 4, 5].flatMap((i) => [
        line(`r${i}`, `R${i}`, red, { plotStyle: 'stepline', lineWidth: 1 }),
        line(`s${i}`, `S${i}`, green, { plotStyle: 'stepline', lineWidth: 1 })
      ])
    ],
    candle
  ),
  study(
    'trend',
    'ALLIGATOR',
    'Williams Alligator',
    [
      source('hl2'),
      ...[13, 8, 5].flatMap((n, i) => [
        length(n, `length${i + 1}`, `Length ${i + 1}`),
        {
          ...offset,
          key: `shift${i + 1}`,
          label: `Offset ${i + 1}`,
          default: [8, 5, 3][i],
          min: 0
        }
      ])
    ],
    [line('jaw', 'Jaw'), line('teeth', 'Teeth', red), line('lips', 'Lips', green)]
  ),
  study('trend', 'ZIGZAG', 'Zig Zag', [percent(5), source()], [line('zigzag', 'Zig Zag')]),
  study('trend', 'PRICE_CHANNEL', 'Price Channel', [length(20), offset], channel, candle)
]
