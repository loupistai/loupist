import {
  intervals,
  isValidSessionTimezone,
  type ChartBar,
  type Timeframe
} from './rpc-contract/chart-params'

export const DAY_MS = 86_400_000

const step = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1H': 3_600_000,
  '4H': 14_400_000,
  '1D': DAY_MS
} as const

const dateFormatters = new Map<string, Intl.DateTimeFormat>()

function dateFormatter(timeZone: string) {
  let formatter = dateFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
    if (dateFormatters.size < 64) {
      dateFormatters.set(timeZone, formatter)
    }
  }
  return formatter
}

export function isIntraday(tf: Timeframe): boolean {
  return tf !== '1D' && tf !== '1W' && tf !== '1M'
}

export function normalizeSessionTimezone(tz?: string): string | undefined {
  const trimmed = tz?.trim()
  if (!trimmed || trimmed === 'UTC' || trimmed === 'Etc/UTC') {
    return undefined
  }
  return isValidSessionTimezone(trimmed) ? trimmed : undefined
}

export function aggregationTimezone(
  sourceResolution: Timeframe,
  sessionTimezone?: string
): string | undefined {
  // Daily/weekly/monthly bars already store canonical UTC date timestamps.
  return isIntraday(sourceResolution) ? normalizeSessionTimezone(sessionTimezone) : undefined
}

type DayBracket = { from: number; until: number; day: number }
const brackets = new WeakMap<Intl.DateTimeFormat, DayBracket>()

function wallTime(formatter: Intl.DateTimeFormat, ms: number) {
  const values: Record<string, number> = {}
  for (const part of formatter.formatToParts(ms)) {
    if (part.type !== 'literal') {
      values[part.type] = Number(part.value)
    }
  }
  // The local clock can extend past Date's maximum representable instant.
  return (
    Date.UTC(values.year, values.month - 1, values.day) +
    ((values.hour * 60 + values.minute) * 60 + values.second) * 1000
  )
}

function exchangeDay(ms: number, tz: string) {
  const formatter = dateFormatter(tz)
  const known = brackets.get(formatter)
  if (known && ms >= known.from && ms < known.until) {
    return known.day
  }
  const from = Math.floor(ms / 1000) * 1000
  const local = wallTime(formatter, from)
  const day = Math.floor(local / DAY_MS) * DAY_MS
  const offset = local - from
  let until = Math.min(day + DAY_MS - offset, 8_640_000_000_001_000)
  // End at an offset transition, even when clocks roll back across midnight.
  if (wallTime(formatter, until - 1000) !== until - 1000 + offset) {
    let lo = from
    while (until - lo > 1000) {
      const mid = lo + Math.floor((until - lo) / 2000) * 1000
      if (wallTime(formatter, mid) === mid + offset) {
        lo = mid
      } else {
        until = mid
      }
    }
  }
  brackets.set(formatter, { from, until, day })
  return day
}

export function bucket(ms: number, tf: Timeframe, sessionTimezone?: string): number {
  const tz = isIntraday(tf) ? undefined : normalizeSessionTimezone(sessionTimezone)
  if (tz) {
    ms = exchangeDay(ms, tz)
  }
  if (tf === '1M') {
    const date = new Date(ms)
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
  }
  if (tf === '1W') {
    return Math.floor((ms + 259_200_000) / 604_800_000) * 604_800_000 - 259_200_000
  }
  return Math.floor(ms / step[tf]) * step[tf]
}

export function supports(resolution: Timeframe, tf: Timeframe): boolean {
  return (
    intervals.indexOf(tf) >= intervals.indexOf(resolution) && !(resolution === '1W' && tf === '1M')
  )
}

export function aggregate(bars: ChartBar[], tf: Timeframe, sessionTimezone?: string): ChartBar[] {
  const result: ChartBar[] = []
  for (const row of bars) {
    addToBucket(result, row, tf, sessionTimezone)
  }
  return result
}

export function addToBucket(
  result: ChartBar[],
  row: ChartBar,
  tf: Timeframe,
  sessionTimezone?: string
) {
  const timestamp = bucket(row.timestamp, tf, sessionTimezone)
  const last = result.at(-1)
  if (!last || last.timestamp !== timestamp) {
    result.push({ ...row, timestamp })
    return
  }
  if (last.high == null || row.high == null) {
    delete last.high
  } else {
    last.high = Math.max(last.high, row.high)
  }
  if (last.low == null || row.low == null) {
    delete last.low
  } else {
    last.low = Math.min(last.low, row.low)
  }
  last.close = row.close
  last.volume = last.volume == null || row.volume == null ? null : last.volume + row.volume
}
