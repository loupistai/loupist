import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { canWakeFromSignal } from '../../shared/automations/workspace-signal'
import { ChartParams, type ChartCommand } from '../../shared/rpc-contract/chart-params'
import { createScriptKernel } from '../../shared/chart-script'
import { checkedScriptRows } from './chart-script-run'
import { signalBars } from './chart-signal-rows'
import { computeSignals } from './chart-signals'
import { ChartStore } from './chart-store'

it('commits one wake per new signal edge across retries, rollback, restart and replay', () => {
  const root = mkdtempSync(join(tmpdir(), 'chart-signals-'))
  const db = join(root, 'charts.sqlite')
  let store = new ChartStore(db)
  const run = (command: ChartCommand, actor: 'user' | 'agent' = 'agent', check?: () => void) => {
    const request = ChartParams.parse({ selector: 'id:workspace', objectId: 'one', command })
    const prepared = store.run('workspace', { ...request, signalWork: 'prepare' }, actor, check)
    if (!prepared.snapshot) {
      return prepared
    }
    expect(prepared.snapshot).not.toHaveProperty('previous.bars')
    expect(prepared.snapshot).not.toHaveProperty('command.bars')
    const computed = computeSignals('workspace', structuredClone(prepared.snapshot))
    return store.run(
      'workspace',
      { ...request, signalWork: { commit: structuredClone(computed) } },
      actor,
      check
    )
  }
  const tick = (seq: number, price: number) =>
    ({
      action: 'stream',
      seq,
      streamId: 'test',
      frames: [{ type: 'tick', atMs: seq * 60_000, price }]
    }) satisfies ChartCommand
  const automationId = '4bc51e46-3614-452a-9623-b501caae1c47'
  const source = 'study("Threshold")\nplot(close)\nsignal(close > 1, "High", key="high")'
  const load = {
    action: 'load',
    mode: 'batch',
    tf: '1m',
    source: 'test',
    bars: [
      { timestamp: 0, close: 1 },
      { timestamp: 60_000, close: 2 }
    ]
  } satisfies ChartCommand
  try {
    run({ ...load, mode: 'live', bars: load.bars.slice(0, 1) })
    const script = run({
      action: 'script-attach',
      slug: 'threshold',
      source,
      layoutRevision: 1
    }).script!
    const id = script.study!.id
    const link = {
      action: 'study-update',
      layoutRevision: 2,
      id,
      patch: {},
      signal: { key: 'high', automationId }
    } satisfies ChartCommand
    run(link)
    const covered = store.run(
      'workspace',
      { selector: 'id:workspace', objectId: 'one', command: tick(1, 2), signalWork: 'prepare' },
      'agent'
    )
    expect(covered.snapshot).toBeUndefined()
    expect(covered.signals).toBeUndefined()
    expect(covered.state?.signalLinks?.[0].through).toBe(0)
    expect(() =>
      run(tick(2, 3), 'agent', () => {
        throw new Error('rollback')
      })
    ).toThrow('rollback')
    const signal = run(tick(2, 3)).signals![0]
    expect(signal.automationId).toBe(automationId)
    expect(signal.signalId).toMatch(/^[0-9a-f]{64}$/)
    expect(run(tick(2, 3)).signals).toBeUndefined()
    expect(run(tick(3, 1)).signals).toBeUndefined()
    store.close()
    store = new ChartStore(db)
    expect(run({ action: 'read-selection' }).state?.signalLinks?.[0].lastWake).toEqual({
      signalId: signal.signalId,
      at: 60_000
    })
    expect(run(load).signals).toBeUndefined()
    const bars = [
      { timestamp: 180000, close: 1 },
      { timestamp: 240000, close: 3 }
    ]
    const next = run({ ...load, bars }).signals![0]
    expect(next.automationId).toBe(automationId)
    expect(next.signalId).not.toBe(signal.signalId)
    expect(run({ ...load, bars }).signals).toBeUndefined()
    expect(run({ ...load, bars: [{ timestamp: 300000, close: 4 }] }).signals).toBeUndefined()
    const revised = run(
      {
        action: 'script-revise',
        id,
        slug: 'threshold',
        source: source.replace('> 1', '> 2'),
        expectedHash: script.versionHash!,
        layoutRevision: 7
      },
      'user'
    )
    expect(revised.state?.signalLinks).toEqual([])
    const live = run({ ...load, mode: 'live', bars: [{ timestamp: 0, close: 1 }] }).state!
    run({ action: 'timeframe', tf: '5m' })
    const layout = run({ action: 'read-selection' }).state!
    run({ ...link, layoutRevision: layout.layoutRevision })
    const close = (seq: number, price: number) => ({
      ...tick(seq, price),
      frames: [{ type: 'tick' as const, atMs: seq * 300000, price }]
    })
    expect(run(close(1, 3)).signals).toBeUndefined()
    expect(() =>
      run(close(2, 4), 'agent', () => {
        throw new Error('rollback')
      })
    ).toThrow('rollback')
    expect(run(close(2, 4))).toMatchObject({
      signals: [{ automationId }],
      state: { signalLinks: [{ tf: '5m', through: 300000 }] }
    })
    expect(run({ ...load, bars: live.bars }).signals).toBeUndefined()
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('drops feedback while the agent is busy or a recent signal run is cooling down', () => {
  expect(
    canWakeFromSignal([{ trigger: 'scheduled', status: 'dispatched', createdAt: 0 }], 600000)
  ).toBe(false)
  const finished = [{ trigger: 'event', status: 'completed', createdAt: 10000 }] as const
  expect(canWakeFromSignal(finished, 309999)).toBe(false)
  expect(canWakeFromSignal(finished, 310000)).toBe(true)
})

it('summarizes recovered edges across a cold restart without replaying the last open bar', () => {
  const root = mkdtempSync(join(tmpdir(), 'chart-backfill-'))
  const path = join(root, 'charts.sqlite')
  let store = new ChartStore(path)
  const run = (command: ChartCommand) =>
    store.run('ws', { selector: 'ws', objectId: 'btc', command }, 'user')
  const automationId = '4bc51e46-3614-452a-9623-b501caae1c47'
  try {
    run({
      action: 'load',
      source: 'fixture',
      mode: 'live',
      tf: '1m',
      bars: [{ timestamp: 0, close: 1 }]
    })
    const script = run({
      action: 'script-attach',
      slug: 'threshold',
      source: 'study("Threshold")\nplot(close)\nsignal(close > 1, "High", key="high")',
      layoutRevision: 1
    }).script!
    run({
      action: 'study-update',
      layoutRevision: 2,
      id: script.study!.id,
      patch: {},
      signal: { key: 'high', automationId }
    })
    const stream = (seq: number, start: number, prices: number[], recovery = false) =>
      run({
        action: 'stream',
        streamId: 'test',
        seq,
        recovery,
        frames: prices.map((price, i) => ({ type: 'tick', price, atMs: (start + i) * 60_000 }))
      })
    expect(stream(1, 1, [3, 1, 3], true).signals).toBeUndefined()
    store.close()
    store = new ChartStore(path)
    const resumed = stream(2, 4, [3])
    expect(resumed.signals).toBeUndefined()
    expect(resumed.state?.signalLinks?.[0]).toMatchObject({
      missed: 2,
      lastMissed: 180_000,
      active: true
    })
    expect(stream(2, 4, [3]).signals).toBeUndefined()
    expect(stream(3, 5, [1]).signals).toBeUndefined()
    expect(stream(4, 6, [3]).signals).toBeUndefined()
    expect(stream(5, 7, [3]).signals?.map((s) => s.automationId)).toEqual([automationId])
    expect(stream(5, 7, [3]).signals).toBeUndefined()
    expect(() => stream(5, 7, [3], true)).toThrow('Conflicting sequence')
    stream(6, 8, [1])
    stream(7, 9, [3])
    const afterSilence = stream(8, 15, [1])
    expect(afterSilence.signals).toBeUndefined()
    expect(afterSilence.state?.signalLinks?.[0]).toMatchObject({
      missed: 3,
      lastMissed: 540_000,
      unresolvedThrough: 540_000
    })
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('uses sessionTimezone on recovery, fences stitched 1D loads, and honors explicit signal.tf', () => {
  const root = mkdtempSync(join(tmpdir(), 'chart-signal-tf-'))
  const path = join(root, 'charts.sqlite')
  const store = new ChartStore(path)
  const run = (command: ChartCommand) =>
    store.run('ws', { selector: 'ws', objectId: 'krx', command }, 'user')
  const automationId = '4bc51e46-3614-452a-9623-b501caae1c47'
  try {
    const dec23 = Date.UTC(2026, 11, 23)
    const dec24 = Date.UTC(2026, 11, 24)
    run({
      action: 'load',
      source: 'KRX Daily',
      mode: 'live',
      tf: '1D',
      sessionTimezone: 'Asia/Seoul',
      bars: [
        { timestamp: dec23, close: 1 },
        { timestamp: dec24, close: 1 }
      ]
    })
    run({
      action: 'load',
      source: 'KRX 1m',
      mode: 'live',
      tf: '1m',
      bars: [{ timestamp: Date.UTC(2026, 11, 23, 23, 0), close: 1 }]
    })
    const script = run({
      action: 'script-attach',
      slug: 'hi',
      source: 'study("Hi")\nplot(close)\nsignal(close > 1, "High", key="high")',
      layoutRevision: 2
    }).script!
    // Stored tf is 1m, explicit signal.tf is 1D.
    const linked = run({
      action: 'study-update',
      layoutRevision: 3,
      id: script.study!.id,
      patch: {},
      signal: { key: 'high', automationId, tf: '1D' }
    })
    expect(linked.state?.signalLinks?.[0].tf).toBe('1D')

    // Loading newer finer history must advance the stitched 1D restoration fence without waking.
    const loaded = run({
      action: 'load',
      source: 'KRX 1m',
      mode: 'live',
      tf: '1m',
      bars: [
        { timestamp: Date.UTC(2026, 11, 23, 23, 0), close: 5 },
        { timestamp: Date.UTC(2026, 11, 24, 23, 0), close: 1 }
      ]
    })
    expect(loaded.signals).toBeUndefined()
    expect(loaded.state?.signalLinks?.[0].restoredThrough).toBe(Date.UTC(2026, 11, 25))

    // Recovery tick at 2026-12-25T23:00Z (= 2026-12-26 KST) must fence Dec 26 in KST, not Dec 25 UTC.
    const rec = run({
      action: 'stream',
      streamId: 'krx',
      seq: 1,
      recovery: true,
      frames: [{ type: 'tick', atMs: Date.UTC(2026, 11, 25, 23, 0), price: 5 }]
    })
    expect(rec.signals).toBeUndefined()
    const nextDay = run({
      action: 'stream',
      streamId: 'krx',
      seq: 2,
      frames: [{ type: 'tick', atMs: Date.UTC(2026, 11, 26, 23, 0), price: 1 }]
    })
    expect(nextDay.signals).toBeUndefined()
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('matches a fresh signal replay when a rolled-back batch retries with identical timestamps', () => {
  const store = new ChartStore(':memory:')
  const source = `study("History")
total = ta.cum(close + nz(volume))
plot(total,key="total")
signal(total > 20,"High",key="high")`
  try {
    const study = store.run(
      'ws',
      {
        selector: 'ws',
        objectId: 'LUMA',
        command: {
          action: 'script-attach',
          slug: 'history',
          source,
          layoutRevision: 0
        }
      },
      'user'
    ).script!.study!
    const replay = (start: number, ...volumes: (number | null)[]) => {
      const bars = volumes.map((volume, i) => ({
        timestamp: (start + i) * 60_000,
        close: 1,
        volume
      }))
      const snapshot = structuredClone(signalBars(bars))
      const rows = checkedScriptRows(study, { scope: 'ws', id: 'LUMA', tf: '1m', bars: snapshot })
      expect(rows).toEqual(createScriptKernel(source).reset(bars))
      return rows.at(-1)
    }
    replay(0, 1, 2, 3)
    replay(0, 1, 2, 4, 5)
    expect(replay(0, 1, 12, 4, 5)).toEqual({ total: 26, high: 1 })
    expect(replay(1, null, 4, 5, 6)).toEqual({ total: 19 })
  } finally {
    store.close()
  }
})
