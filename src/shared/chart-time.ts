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
      day: '2-digit'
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

function localCalendarDate(ms: number, timeZone: string): { y: number; m: number; d: number } {
  let y = 0
  let m = 1
  let d = 1
  for (const part of dateFormatter(timeZone).formatToParts(new Date(ms))) {
    if (part.type === 'year') {
      y = Number(part.value)
    } else if (part.type === 'month') {
      m = Number(part.value)
    } else if (part.type === 'day') {
      d = Number(part.value)
    }
  }
  return { y, m, d }
}

export function bucket(ms: number, tf: Timeframe, sessionTimezone?: string): number {
  const tz = isIntraday(tf) ? undefined : normalizeSessionTimezone(sessionTimezone)
  if (tz) {
    const { y, m, d } = localCalendarDate(ms, tz)
    if (tf === '1M') {
      return Date.UTC(y, m - 1, 1)
    }
    const dayMs = Date.UTC(y, m - 1, d)
    if (tf === '1W') {
      const dow = new Date(dayMs).getUTCDay()
      return dayMs - ((dow + 6) % 7) * DAY_MS
    }
    return dayMs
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
    const timestamp = bucket(row.timestamp, tf, sessionTimezone)
    const last = result.at(-1)
    if (!last || last.timestamp !== timestamp) {
      result.push({ ...row, timestamp })
      continue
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
  return result
}
