import { normalizeStudies } from './chart-compute/instances'
import type { ChartState, ChartView } from './chart'
import type { ChartBar } from './rpc-contract/chart-params'
export type SamplePriceBar = {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume: number
  note?: string
}

export const SAMPLE_SERIES_META = {
  symbol: 'LUMA',
  name: 'Luma Photonics Corp.',
  market: 'Sample',
  currency: 'USD',
  revision: 'v2026.10.29-sample',
  sourceLabel: 'Sample snapshot · Read-only',
  rangeLabel: 'Oct 8–29, 2026 (16 trading days)',
  eventDate: '2026-10-19',
  publishedAt: '2026-10-20',
  headlineNote: 'Q3 Investor Briefing: HBM4 optical interconnect yield & packaging capacity update.'
} as const

// 16 regular-session trading days (Mon–Fri only, skipping Oct 10–11, 17–18, 24–25 weekends).
const SAMPLE_LUMA_BARS: readonly SamplePriceBar[] = [
  { date: '2026-10-08', open: 106.8, high: 107.9, low: 106.1, close: 107.2, volume: 312000 },
  { date: '2026-10-09', open: 107.4, high: 108.5, low: 106.9, close: 108.1, volume: 294000 },
  { date: '2026-10-12', open: 108.2, high: 109.6, low: 107.8, close: 109.4, volume: 331000 },
  { date: '2026-10-13', open: 109.5, high: 110.8, low: 109, close: 110.2, volume: 308000 },
  { date: '2026-10-14', open: 110.1, high: 111.7, low: 109.8, close: 111.5, volume: 342000 },
  { date: '2026-10-15', open: 111.4, high: 112.4, low: 110.9, close: 112, volume: 289000 },
  { date: '2026-10-16', open: 112.1, high: 113.2, low: 111.8, close: 112.7, volume: 315000 },
  {
    date: '2026-10-19',
    open: 113.4,
    high: 118.9,
    low: 113.1,
    close: 118.3,
    volume: 508000,
    note: 'Q3 Investor Briefing (+4.97% 1D)'
  },
  { date: '2026-10-20', open: 118.1, high: 119, low: 116.8, close: 117.4, volume: 421000 },
  { date: '2026-10-21', open: 117.2, high: 117.8, low: 115.6, close: 116.1, volume: 367000 },
  { date: '2026-10-22', open: 116, high: 116.9, low: 114.9, close: 115.4, volume: 339000 },
  { date: '2026-10-23', open: 115.5, high: 116.2, low: 114.4, close: 114.9, volume: 318000 },
  { date: '2026-10-26', open: 115, high: 116.1, low: 114.6, close: 115.6, volume: 295000 },
  { date: '2026-10-27', open: 115.7, high: 116.4, low: 114.8, close: 115.2, volume: 304000 },
  { date: '2026-10-28', open: 115.3, high: 116.3, low: 114.9, close: 115.9, volume: 326000 },
  { date: '2026-10-29', open: 115.8, high: 116.9, low: 115.5, close: 116.4, volume: 348000 }
]

const cents = (n: number) => Math.round(n * 100) / 100
export function sampleDays(): ChartBar[] {
  const days: ChartBar[] = SAMPLE_LUMA_BARS.map(({ date, open, high, low, close, volume }) => ({
    timestamp: Date.parse(date),
    open,
    high,
    low,
    close,
    volume
  }))
  let seed = 194
  const random = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  let close = 106.8
  for (let timestamp = days[0].timestamp - 86400000; days.length < 260; timestamp -= 86400000) {
    if ([0, 6].includes(new Date(timestamp).getUTCDay())) {
      continue
    }
    const open = cents(close + (random() - 0.53) * 3.6)
    days.unshift({
      timestamp,
      open,
      close,
      high: cents(Math.max(open, close) + random() * 1.4),
      low: cents(Math.min(open, close) - random() * 1.4),
      volume: Math.round(170000 + random() * 220000)
    })
    close = cents(open + (random() - 0.5) * 0.6)
  }
  return days
}

export const replayId = 'LUMA-replay'
export const replaySource = 'LUMA · Minute replay'
export function isChartReplay(state: ChartView) {
  return state.objectRef.id === replayId && state.source === replaySource
}

export function sampleMinutes(): ChartBar[] {
  return SAMPLE_LUMA_BARS.flatMap((day, d) => {
    let open = day.open
    const weights = Array.from(
      { length: 390 },
      (_, i) => 1 + Math.cos(i / 62) * 0.45 + Math.abs(Math.sin(i * 21 + d))
    )
    const total = weights.reduce((sum, n) => sum + n, 0)
    let remaining = day.volume
    return weights.map((weight, i) => {
      const progress = (i + 1) / 390
      const noise =
        (Math.sin(i / 13 + d) + Math.sin(i / 5) * 0.5 + Math.sin(i * 97) * 0.23) *
        Math.sin(Math.PI * progress)
      const close = cents(
        Math.min(
          day.high,
          Math.max(day.low, day.open + (day.close - day.open) * progress + noise * 0.32)
        )
      )
      const high = i === 330 ? day.high : Math.min(day.high, cents(Math.max(open, close) + 0.04))
      const low = i === 49 ? day.low : Math.max(day.low, cents(Math.min(open, close) - 0.04))
      const volume = i === 389 ? remaining : Math.round((weight / total) * day.volume)
      remaining -= volume
      const bar = {
        timestamp: Date.parse(`${day.date}T13:30:00Z`) + i * 60000,
        open,
        close,
        high,
        low,
        volume
      }
      open = close
      return bar
    })
  })
}

export const sampleSource = 'LUMA · Synthetic USD'
export const legacySampleSource = 'LUMA · Synthetic XNAS / USD'
export function initialChart(id: string): ChartState {
  if (id === replayId) {
    return {
      ...initialChart('LUMA'),
      objectRef: { kind: 'chart', id },
      source: replaySource,
      tf: '1m',
      resolution: '1m',
      bars: sampleMinutes().slice(390 * 7 - 120, 390 * 7),
      events: []
    }
  }
  const sample = id === 'LUMA'
  return {
    sample,
    objectRef: { kind: 'chart', id },
    cursor: 0,
    revision: 0,
    layoutRevision: 0,
    tf: '1D',
    resolution: '1D',
    source: sample ? sampleSource : 'No data',
    bars: sample ? sampleDays() : [],
    drawings: [],
    studies: normalizeStudies(sample ? ['MA', 'VOL', 'MACD'] : ['VOL']),
    events: sample
      ? [
          {
            eventDate: SAMPLE_SERIES_META.eventDate,
            publishedAt: SAMPLE_SERIES_META.publishedAt,
            text: 'Q3 investor briefing'
          }
        ]
      : []
  }
}
