import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ChartParams, type ChartCommand } from '../../shared/rpc-contract/chart-params'
import { aggregate, compareLatest, feedStatus } from '../../shared/chart'
import { chartReceipt } from './chart-receipt'
import { chartScope } from './investment-storage'
import { ChartStore } from './chart-store'

it('keeps edits made after a chart replacement was reviewed', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand) =>
    store.run('work', { selector: 'id:work', objectId: '삼성.csv', command }, 'user').state!
  try {
    const load = {
      action: 'load',
      tf: '1D',
      source: '삼성.csv',
      bars: [{ timestamp: 0, close: 7 }]
    } satisfies ChartCommand
    const first = run({ ...load, expectedCursor: 0 })
    run({ action: 'draw', kind: 'level', points: [{ timestamp: 0, value: 6 }] })
    expect(() =>
      run({ ...load, expectedCursor: first.cursor, bars: [{ timestamp: 0, close: 9 }] })
    ).toThrow('Chart changed')
    expect(run({ action: 'read-selection' })).toMatchObject({
      bars: [{ close: 7 }],
      drawings: [{ kind: 'level', points: [{ value: 6 }] }]
    })
  } finally {
    store.close()
  }
})

it('rolls only contiguous batches, preserves unknown volume and resumes after gaps', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand) =>
    store.run('a', { selector: 'id:a', objectId: 'A', command }, 'agent').state!
  const stream = (seq: number, atMs: number, size?: number) =>
    run({
      action: 'stream',
      seq,
      streamId: 't',
      frames: [{ type: 'tick', atMs, price: seq * 2, size }]
    })
  try {
    run({ action: 'load', source: 'test', tf: '1m', bars: [{ timestamp: 0, close: 1 }] })
    stream(1, 60000, 10)
    const second = stream(2, 119999, 3)
    expect(stream(2, 119999, 3).cursor).toBe(second.cursor)
    expect(second.bars.at(-1)).toEqual({
      timestamp: 60000,
      open: 2,
      high: 4,
      low: 2,
      close: 4,
      volume: 13
    })
    const gap = stream(4, 120001)
    expect(gap.feed?.seq).toBe(2)
    expect(feedStatus(gap.feed, 0)).toBe('Reconnecting')
    const next = stream(3, 120000)
    expect(next.bars[2]).toEqual({
      timestamp: 120000,
      open: 6,
      high: 6,
      low: 6,
      close: 6,
      volume: null
    })
    expect(feedStatus(next.feed, next.feed!.received)).toBe('Reconnecting')
    const resumed = stream(4, 120001, 2)
    expect(feedStatus(resumed.feed, resumed.feed!.received)).toBe('Live')
    expect(feedStatus(resumed.feed, resumed.feed!.received + 30001)).toBe('Stale')
    expect(resumed.bars[2].volume).toBeNull()
    expect(aggregate(next.bars, '1D')).toEqual([{ timestamp: 0, close: 6, volume: null }])
  } finally {
    store.close()
  }
})

it('replays an immutable selection after a corrected bar and restart without crossing layers or workspaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chart-test-'))
  const path = join(dir, 'chart.sqlite')
  let store = new ChartStore(path)
  const run = (command: ChartCommand, author: 'agent' | 'user' = 'agent') =>
    store.run('a', ChartParams.parse({ selector: 'id:a', objectId: 'A', command }), author).state!
  try {
    run({
      action: 'load',
      source: 'fixture',
      tf: '1D',
      bars: [{ timestamp: 0, close: 3, volume: 0 }],
      events: [{ eventDate: '1970-01-01', publishedAt: '1970-01-02', text: 'Report' }]
    })
    run({ action: 'indicator', study: 'RSI', enabled: true })
    const drawing = { action: 'draw', kind: 'level', points: [{ timestamp: 0, value: 3 }] } as const
    run({ ...drawing, points: [...drawing.points] }, 'user')
    run({ ...drawing, points: [...drawing.points] })
    const snapshot = run(
      { action: 'select', tf: '1D', revision: 1, layoutRevision: 4, from: 0, to: 0 },
      'user'
    ).selection!
    run({ action: 'clear' })
    run({
      action: 'stream',
      seq: 1,
      streamId: 'x',
      frames: [{ type: 'correct', baseRevision: 1, bar: { timestamp: 0, close: 4, volume: 0 } }]
    })
    run({ action: 'select', tf: '1D', revision: 2, layoutRevision: 5, from: 0, to: 0 }, 'user')
    run({
      action: 'stream',
      seq: 2,
      streamId: 'x',
      frames: [{ type: 'bar', bar: { timestamp: 0, close: 5, volume: 0 } }]
    })
    store.close()
    store = new ChartStore(path)
    run({
      action: 'load',
      source: 'second',
      tf: '1D',
      bars: [{ timestamp: 0, close: 90, volume: 0 }]
    })
    const command = { action: 'read-selection', revision: snapshot.id } as const
    const state = run(command)
    expect(chartReceipt({ objects: [], state }, command)).toMatchObject({
      source: 'fixture',
      last: { close: 3 },
      revision: 1,
      studies: ['VOL', 'RSI'],
      drawings: [{ author: 'user' }, { author: 'agent' }],
      selection: {
        bars: [{ close: 3, volume: 0 }],
        drawings: [{ author: 'user' }, { author: 'agent' }],
        events: [{ eventDate: '1970-01-01', publishedAt: '1970-01-02' }]
      }
    })
    expect(
      compareLatest(
        state.selection!,
        store.run('a', { selector: 'id:a', objectId: 'A', command }, 'user').current!
      )
    ).toEqual([{ timestamp: 0, field: 'close', before: 3, after: 90 }])
    expect(() => store.run('b', { selector: 'id:b', objectId: 'A', command }, 'agent')).toThrow(
      'Unknown citation'
    )
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps recreated worktrees out of a previous chart scope', () => {
  const store = new ChartStore(':memory:')
  try {
    const scope = (id: string) => chartScope('project', 'workspace', id, 'same-path')
    const base = { objectId: 'test', selector: 'id:workspace' }
    store.run(
      scope('old'),
      {
        ...base,
        command: { action: 'load', source: 'a', tf: '1D', bars: [{ timestamp: 0, close: 7 }] }
      },
      'user'
    )
    expect(
      store.run(scope('new'), { ...base, command: { action: 'list' } }, 'user').objects
    ).toEqual([])
    const legacy = 'legacy'
    store.run(
      legacy,
      {
        ...base,
        command: { action: 'load', tf: '1D', source: 'legacy', bars: [{ timestamp: 0, close: 2 }] }
      },
      'user'
    )
    const revision = store.run(
      legacy,
      {
        ...base,
        command: { action: 'select', tf: '1D', revision: 1, layoutRevision: 1, from: 0, to: 0 }
      },
      'user'
    ).state!.selection!.id
    const restore = { ...base, command: { action: 'list', recoverLegacy: true } } as const
    expect(store.run(scope('new'), restore, 'agent', undefined, legacy).objects).toEqual([])
    expect(() =>
      store.run(
        scope('new'),
        restore,
        'user',
        () => {
          throw new Error('denied')
        },
        legacy
      )
    ).toThrow('denied')
    expect(store.run(scope('new'), restore, 'user', undefined, legacy).objects).toEqual(['test'])
    expect(
      store.run(scope('new'), { ...base, command: { action: 'read-selection', revision } }, 'user')
        .state?.bars[0].close
    ).toBe(2)
  } finally {
    store.close()
  }
})

it('preserves independent native series, active feed and aggregate fallback across reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chart-resolutions-'))
  const path = join(dir, 'chart.sqlite')
  let store = new ChartStore(path)
  const run = (command: ChartCommand, objectId = 'daily') =>
    store.run('work', ChartParams.parse({ selector: 'id:work', objectId, command }), 'agent')
  const daily = {
    action: 'load',
    symbol: 'ABC',
    source: 'Settlements',
    tf: '1D',
    bars: [
      { timestamp: 0, close: 100 },
      { timestamp: 86400000, close: 105 }
    ]
  } as const
  try {
    run({ ...daily, bars: [...daily.bars], mode: 'batch' }, 'other')
    run({
      action: 'load',
      tf: '1m',
      source: 'Tape',
      symbol: 'ABC',
      bars: [{ timestamp: 0, close: 2 }]
    })
    const batch = {
      action: 'stream',
      streamId: 'abc',
      tf: '1m',
      seq: 1,
      frames: [{ type: 'bar', bar: { timestamp: 60000, close: 3 } }]
    } satisfies ChartCommand
    run({ ...daily, bars: [...daily.bars] })
    expect(run(batch).state?.feedResolution).toBe('1m')
    expect(() => run({ ...batch, tf: '1D' })).toThrow('Stream resolution changed')
    run({ ...daily, bars: [...daily.bars] })
    run({ ...batch, seq: 2, frames: [{ type: 'bar', bar: { timestamp: 60000, close: 4 } }] })
    store.close()
    store = new ChartStore(path)
    const list = run({ action: 'list' })
    expect(list.summaries).toMatchObject([
      {
        id: 'daily',
        symbol: 'ABC',
        tf: '1D',
        resolutions: ['1m', '1D'],
        mode: 'live',
        source: 'Settlements',
        close: 105,
        delta: 5,
        feed: { seq: 2 },
        updatedAt: expect.any(Number)
      },
      { id: 'other', symbol: 'ABC', mode: 'batch', resolutions: ['1D'] }
    ])
    expect(run({ action: 'timeframe', tf: '1W' }).state).toMatchObject({
      resolution: '1D',
      bars: [{ close: 105 }]
    })
    expect(run({ action: 'timeframe', tf: '5m' }).state).toMatchObject({
      resolution: '1m',
      source: 'Tape',
      bars: [{ close: 4 }]
    })
    expect(run({ action: 'timeframe', tf: '1m' }).state?.bars).toEqual([
      { timestamp: 0, close: 2 },
      { timestamp: 60000, close: 4 }
    ])
    expect(run({ action: 'mode', mode: 'fixed' }).state?.feed).toBeUndefined()
    expect(() => run(batch)).toThrow('Live')
    expect(() => run(batch, 'other')).toThrow('Live')
    run({ action: 'mode', mode: 'live' })
    expect(run(batch).state?.feed?.seq).toBe(1)
    expect(run({ action: 'timeframe', tf: '1D' }).state?.bars).toEqual(daily.bars)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps a Watchlist ID and immutable citation through rename and deletion, fencing stale deletes after recreation', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand, check?: () => void) =>
    store.run('work', { selector: 'id:work', objectId: 'watch:abc', command }, 'user', check)
  const load = {
    action: 'load',
    source: 'Feed',
    tf: '1D',
    bars: [{ timestamp: 0, close: 41 }]
  } satisfies ChartCommand
  try {
    run(load)
    const revision = run({
      action: 'select',
      tf: '1D',
      from: 0,
      to: 0,
      revision: 1,
      layoutRevision: 1
    }).state!.selection!.id
    run({ action: 'draw', kind: 'level', points: [{ timestamp: 0, value: 42 }] })
    const renamed = run({ action: 'rename', name: 'Other name' }).state!
    expect(renamed.objectRef.id).toBe('watch:abc')
    expect(run({ action: 'list' }).summaries).toMatchObject([
      { id: 'watch:abc', name: 'Other name' }
    ])
    const remove = { action: 'delete', expectedCursor: renamed.cursor } satisfies ChartCommand
    expect(() =>
      store.run('work', { selector: 'id:work', objectId: 'watch:abc', command: remove }, 'agent')
    ).toThrow('user edits')
    expect(() =>
      run(remove, () => {
        throw new Error('detached')
      })
    ).toThrow('detached')
    expect(run({ action: 'list' }).objects).toEqual(['watch:abc'])
    run(remove)
    expect(run({ action: 'open', revision }).state?.bars[0].close).toBe(41)
    expect(() => run({ action: 'open' })).toThrow('Unknown chart')
    expect(() => run({ action: 'timeframe', tf: '1D' })).toThrow('Unknown chart')
    expect(run({ action: 'list' }).objects).toEqual([])
    expect(run({ action: 'read-selection', revision }).state?.bars).toEqual([
      { timestamp: 0, close: 41 }
    ])
    expect(() =>
      run({ action: 'stream', streamId: 'x', seq: 1, frames: [{ type: 'heartbeat' }] })
    ).toThrow()
    run({ ...load, expectedCursor: 0, bars: [{ timestamp: 0, close: 67 }] })
    expect(() => run(remove)).toThrow('Chart changed')
    expect(run({ action: 'read-selection', revision }).state?.bars[0].close).toBe(41)
    expect(run({ action: 'read-selection' }).state?.bars[0].close).toBe(67)
  } finally {
    store.close()
  }
})

it('retains the last actual price time across heartbeats, gaps and restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'chart-heartbeat-'))
  const path = join(root, 'bars.sqlite')
  let store = new ChartStore(path)
  const stream = (seq: number, kind: 'tick' | 'heartbeat', recovery = false) =>
    store.run(
      'book',
      {
        selector: 'id:book',
        objectId: 'one',
        command: {
          action: 'stream',
          streamId: 'source',
          seq,
          recovery,
          frames: [
            kind === 'tick'
              ? { type: 'tick', atMs: seq * 60_000, price: seq }
              : { type: 'heartbeat' }
          ]
        }
      },
      'agent'
    ).state!.feed!
  try {
    const initial = stream(1, 'tick')
    store.close()
    store = new ChartStore(path)
    const alive = stream(2, 'heartbeat')
    expect(alive.pricedAt).toBe(initial.received)
    expect(feedStatus(alive, initial.received + 30001)).toBe('Stale')
    expect(stream(4, 'tick').reconnecting).toBe(true)
    const recovered = stream(3, 'tick', true)
    expect(feedStatus(recovered, recovered.received)).toBe('Reconnecting')
    expect(stream(4, 'heartbeat').recovering).toBe(true)
    const live = stream(5, 'tick')
    expect(live.recovering).toBe(false)
    expect(feedStatus(live, live.received)).toBe('Live')
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
