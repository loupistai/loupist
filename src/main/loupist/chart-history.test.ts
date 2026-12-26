import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ChartCommand } from '../../shared/rpc-contract/chart-params'
import Database from '../sqlite/sync-database'
import { ChartStore } from './chart-store'

it('migrates a legacy full history and rolls past a chunk boundary without losing the tail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chart-history-'))
  const path = join(dir, 'store.sqlite')
  new ChartStore(path).close()
  const db = new Database(path)
  let store = new ChartStore(db)
  const run = (command: ChartCommand) =>
    store.run('a', { selector: 'id:a', objectId: 'A', command }, 'user').state!
  try {
    const bars = Array.from({ length: 100_000 }, (_, i) => ({
      timestamp: i * 60_000,
      close: i + 1
    }))
    run({ action: 'load', source: 'history', tf: '1m', bars })
    const body = () => String(db.prepare('SELECT data FROM charts').get()!.data)
    const legacy = { ...JSON.parse(body()), bars, histories: undefined }
    db.prepare('UPDATE charts SET data=?').run(JSON.stringify(legacy))
    db.exec("DELETE FROM records WHERE family='chart_bars'")
    store = new ChartStore(db)
    expect(run({ action: 'read-selection' }).bars).toHaveLength(100_000)
    const tick = (seq: number, atMs: number) =>
      run({ action: 'stream', seq, streamId: 't', frames: [{ type: 'tick', atMs, price: seq }] })
    tick(1, 6_000_000_000)
    tick(2, 6_000_000_001)
    expect(body().length).toBeLessThan(8192)
    db.exec(
      'CREATE TEMP TABLE writes AS SELECT scope FROM records WHERE 0; CREATE TEMP TRIGGER written AFTER INSERT ON records BEGIN INSERT INTO writes VALUES(new.scope); END;'
    )
    run({
      action: 'stream',
      seq: 3,
      streamId: 't',
      frames: Array.from({ length: 257 }, (_, i) => ({
        type: 'tick',
        atMs: 6_000_060_000 + i * 60_000,
        price: i + 20
      }))
    })
    expect(db.prepare('SELECT count(*) AS n FROM writes').get()?.n).toBeLessThanOrEqual(4)
    store = new ChartStore(db)
    const restored = run({ action: 'read-selection' })
    expect(restored.bars).toHaveLength(100_000)
    expect(restored.bars[0]).toEqual({ timestamp: 15480000, close: 259 })
    expect(restored.bars.at(-258)).toMatchObject({ timestamp: 6_000_000_000, close: 2 })
    expect(restored.bars.at(-1)).toMatchObject({ timestamp: 6_015_420_000, close: 276 })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reuses history across unrelated peer commits but observes changed tails and rejects edited scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chart-peer-'))
  const path = join(dir, 'store.sqlite')
  const store = new ChartStore(path)
  const peer = new Database(path)
  const run = (command: ChartCommand) =>
    store.run('a', { selector: 'id:a', objectId: 'A', command }, 'user').state!
  try {
    run({
      action: 'load',
      source: 'test',
      tf: '1m',
      mode: 'live',
      bars: Array.from({ length: 300 }, (_, i) => ({ timestamp: i * 60000, close: i + 1 }))
    })
    run({
      action: 'script-attach',
      slug: 'threshold',
      source: 'study("Threshold")\nplot(close)',
      layoutRevision: 1
    })
    const tick = (seq: number) =>
      run({
        action: 'stream',
        streamId: 't',
        seq,
        frames: [{ type: 'tick', atMs: 18000000 + seq, price: seq }]
      })
    tick(1)
    const current = tick(2)
    peer.exec("INSERT INTO records VALUES('watch','peer',1,x'00')")
    expect(run({ action: 'read-selection' }).bars).toBe(current.bars)
    peer.exec("UPDATE tails SET data=json_set(data,'$.last.close',77)")
    expect(() => run({ action: 'read-selection' })).toThrow('Invalid chart summary')
    peer.exec("UPDATE tails SET data=json_set(data,'$.last.high',77)")
    expect(run({ action: 'read-selection' }).bars.at(-1)?.close).toBe(77)
    peer.exec("UPDATE charts SET data=json_set(data,'$.studies[#-1].origin.source','changed')")
    expect(() => run({ action: 'study-list' })).toThrow('Invalid script version')
    peer.exec('DELETE FROM charts')
    expect(() => run({ action: 'open' })).toThrow('Unknown chart')
  } finally {
    peer.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
