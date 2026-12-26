import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from '../../sqlite/sync-database'
import { signalSchema, type HealthSignal } from '../../../shared/loupist/curation-signals'
import { openCache } from '../asset-cache/open-cache'
import { profileFolder } from '../profile-folders'
import { initializeFormat } from '../sqlite-format'
import { key } from '../contract'

export type SignalWork = { scope: string } & (
  | { op: 'list'; manualOnly?: boolean }
  | { op: 'add'; item: HealthSignal }
  | {
      op: 'refresh'
      items: HealthSignal[]
      pages: string[]
      drain: HealthSignal[]
      checked?: string
      world?: 'overview' | string[]
    }
)
const severityOrder = `CASE json_extract(data,'$.kind')
  WHEN 'contested_claim' THEN 0
  WHEN 'stale_claim' THEN 1
  WHEN 'forecast_due' THEN 2
  WHEN 'duplicate_page' THEN 3
  WHEN 'duplicate_entity' THEN 4
  WHEN 'distillation_lag' THEN 5
  WHEN 'broken_binding' THEN 6
  ELSE 7 END`
const name = 'curation-signals-v1.sqlite'
export function signalQueue(directory: string) {
  let db: Database | undefined
  async function run(work: SignalWork, live: () => void) {
    const { scope, op } = work
    if (!db) {
      if (op === 'list' || (op === 'refresh' && !work.items.length)) {
        try {
          await lstat(join(profileFolder(directory, 'loupist-asset-cache'), name))
        } catch (e) {
          if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
            return []
          }
          throw e
        }
      }
      db = await openCache(directory, name, (conn) => {
        initializeFormat(conn, {
          version: 1,
          application: 0x4c435552,
          schema: {
            signals:
              'CREATE TABLE signals(scope TEXT NOT NULL, id TEXT NOT NULL, page TEXT, data TEXT NOT NULL, manual INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(scope,id)) STRICT'
          },
          verify: () => {}
        })
        conn.pragma('journal_mode=WAL')
      })
    }
    live()
    if (op !== 'list') {
      db.exec('BEGIN IMMEDIATE')
      try {
        const now = Date.now()
        if (op === 'refresh') {
          const clear = db.prepare(`DELETE FROM signals WHERE scope=? AND page=? AND manual=0
            AND (page=? OR (json_extract(data,'$.revisionId') IS NULL AND json_extract(data,'$.kind')!='broken_binding'))`)
          for (const page of work.pages) {
            clear.run(scope, page, work.checked ?? null)
          }
          if (work.world === 'overview') {
            db.prepare('DELETE FROM signals WHERE scope=? AND page IS NULL AND manual=0').run(scope)
          } else if (work.world?.length) {
            const removeWorld =
              db.prepare(`DELETE FROM signals WHERE scope=? AND page IS NULL AND manual=0
               AND json_extract(data,'$.revisionId')=?`)
            for (const id of work.world) {
              removeWorld.run(scope, id)
            }
          }
          const remove = db.prepare('DELETE FROM signals WHERE scope=? AND id=?')
          for (const row of work.drain) {
            remove.run(scope, key('signal', row))
          }
        }
        const insert = db.prepare(
          'INSERT INTO signals VALUES (?,?,?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET updated=excluded.updated,manual=max(manual,excluded.manual)'
        )
        for (const item of op === 'add' ? [work.item] : work.items) {
          const row = signalSchema.parse(item)
          insert.run(
            scope,
            key('signal', row),
            row.pageId ?? null,
            JSON.stringify(row),
            Number(op === 'add'),
            now
          )
        }
        db.prepare(
          `DELETE FROM signals WHERE scope=? AND (updated<? OR id NOT IN (SELECT id FROM signals WHERE scope=? ORDER BY manual DESC,${severityOrder},updated DESC,id LIMIT 1024))`
        ).run(scope, now - 30 * 86400000, scope)
        live()
        db.exec('COMMIT')
      } finally {
        if (db.isTransaction) {
          db.exec('ROLLBACK')
        }
      }
    }
    return db
      .prepare(
        `SELECT data FROM signals WHERE scope=? AND updated>? AND manual>=? ORDER BY manual DESC,${severityOrder},updated DESC,id LIMIT 1024`
      )
      .all(scope, Date.now() - 30 * 86400000, Number(op === 'list' && !!work.manualOnly))
      .map((r) => signalSchema.parse(JSON.parse(String(r.data))))
  }
  return { run, close: () => db?.close() }
}
