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
