import { expect, it } from 'vitest'
import { applyChartTail, type BoundChart } from '../../shared/chart'
import type { ChartBar, ChartCommand, Timeframe } from '../../shared/rpc-contract/chart-params'
import { ChartStore } from './chart-store'

const day = 86_400_000
const bar = (timestamp: number, close: number): ChartBar => ({
  timestamp,
  open: close,
  high: close,
  low: close,
  close,
  volume: 1
})

// Deliberately independent of production bucket, ranking, stitching and tail logic.
function fold(rows: ChartBar[], key: (ms: number) => number) {
  const groups = new Map<number, ChartBar[]>()
  for (const row of rows) {
    const stamp = key(row.timestamp)
    if (!groups.has(stamp)) {
      groups.set(stamp, [])
    }
    groups.get(stamp)!.push(row)
  }
  return Array.from(groups, ([timestamp, group]) => ({
    timestamp,
    open: group[0].open,
    high: Math.max(...group.map((row) => row.high!)),
    low: Math.min(...group.map((row) => row.low!)),
    close: group.at(-1)!.close,
    volume: group.reduce((sum, row) => sum + row.volume!, 0)
  }))
}

it.each(['UTC', 'America/New_York', 'Asia/Seoul'])(
  'replays every pane against a full calendar read through contributor changes and rollover in %s',
  (timeZone) => {
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone })
    const localDay = (ms: number) => Date.parse(`${date.format(ms)}T00:00:00Z`)
    const start = Date.UTC(2026, 2, 6, 12)
    const daily = [bar(localDay(start) - day, 50), bar(localDay(start), 60)]
    const slow = [bar(start, 70), bar(start + day, 80), bar(start + 2 * day, 90)]
    const fast = [bar(start, 71), bar(start + day, 81)]
    const events = [{ eventDate: '2026-03-06', publishedAt: null, text: 'Report' }]
    const store = new ChartStore(':memory:')
    const run = (command: ChartCommand) =>
      store.run('scope', { selector: 'id:scope', objectId: 'ABC', command }, 'user')
    const read = (tf: Timeframe): BoundChart => ({
      ...run({ action: 'read-selection', tf }).state!,
      scopeKey: 'scope'
    })
    try {
      run({
        action: 'load',
        source: 'Daily',
        tf: '1D',
        bars: daily,
        events,
        sessionTimezone: timeZone
      })
      run({ action: 'load', source: 'Slow', tf: '5m', bars: slow, synthetic: true })
      run({ action: 'load', source: 'Fast', tf: '1m', bars: fast.slice(), mode: 'live' })
      run({ action: 'timeframe', tf: '1D' })
      const panes = (['1D', '1W', '1M', '1m'] as const).map(read)
      let seq = 0
      for (const offset of [1, 2, 2, 2.5, 2.5 + 1 / 1440, 3, 25, 26]) {
        const row = bar(start + Math.round(offset * 1440) * 60000, 100 + ++seq)
        if (fast.at(-1)!.timestamp === row.timestamp) {
          fast.pop()
        }
        fast.push(row)
        const { stream, summary } = run({
          action: 'stream',
          streamId: 'feed',
          seq,
          frames: [{ type: 'bar', bar: row }]
        })
        const useSlow = seq === 1
        const intraday = fold(useSlow ? slow : fast, localDay)
        const days = [daily[0], { ...intraday[0], open: 60, low: 60 }, ...intraday.slice(1)]
        for (const [i, previous] of panes.entries()) {
          const { tf } = previous
          const next = applyChartTail(previous, {
            workspace: 'work',
            scopeKey: 'scope',
            objectRef: previous.objectRef,
            cursor: stream!.cursor,
            tail: stream!.tail,
            summary
          })
          const fresh = read(tf)
          const pane = next ?? fresh
          panes[i] = pane
          const expected =
            tf === '1m'
              ? fast
              : tf === '1D'
                ? days
                : fold(days, (ms) => {
                    const d = new Date(ms)
                    return tf === '1M' ? d.setUTCDate(1) : ms - ((d.getUTCDay() + 6) % 7) * day
                  })
          expect(pane.bars).toEqual(expected)
          expect(pane).toMatchObject({
            source: tf === '1m' ? 'Fast' : 'Daily',
            events,
            resolution: tf === '1m' ? '1m' : '1D',
            headline: { price: days.at(-1)!.close, referenceClose: days.at(-2)!.close }
          })
          expect(pane.synthetic).toBe(tf !== '1m' && useSlow ? true : undefined)
          expect(pane.bars).toEqual(fresh.bars)
          expect(pane.headline).toEqual(fresh.headline)
          if (seq > 2) {
            expect(next?.coverage).toEqual({ candles: true, volume: true })
          }
        }
      }
    } finally {
      store.close()
    }
  }
)
