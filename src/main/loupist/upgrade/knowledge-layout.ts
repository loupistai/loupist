import { requireOfflineKnowledge } from '../../../shared/loupist/upgrade/inventory'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import Database from '../../sqlite/sync-database'
import { KnowledgeFailure } from '../knowledge-boundary'
import { pinKnowledgeFile } from '../knowledge-files'
import { requireThat } from '../contract'
import manifest from '../../../../crates/loupist-knowledge/schema-manifest.json'
const layouts = new Map(manifest.map((row) => [row.version, row]))

export function requireLayout(db: Database) {
  const version = db.pragma('main.user_version', { simple: true })
  const layout = typeof version === 'number' ? layouts.get(version) : undefined
  if (
    !db.isTransaction ||
    db.pragma('main.application_id', { simple: true }) !== 0x41494531 ||
    typeof version !== 'number' ||
    !layout
  ) {
    throw new KnowledgeFailure('unsupported')
  }
  const rows = db
    .prepare(`SELECT type,name,tbl_name,sql FROM main.sqlite_schema
      WHERE NOT (type='table' AND name=tbl_name AND (
        (name='sqlite_stat1' AND sql IS 'CREATE TABLE sqlite_stat1(tbl,idx,stat)') OR
        (name='sqlite_stat4' AND sql IS 'CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)')
      )) ORDER BY type,name LIMIT ?`)
    .all(layout.count + 1)
    .map(({ type, name, tbl_name, sql }) => [type, name, tbl_name, sql])
  const digest = createHash('sha256')
    .update(JSON.stringify(['aie.knowledge.v1', 'schema', rows]))
    .digest('hex')
  if (rows.length !== layout.count || digest !== layout.digest) {
    throw new KnowledgeFailure('unsupported')
  }
  return version
}

export function inspectKnowledgeFiles(path: string, uid = process.getuid?.()) {
  requireOfflineKnowledge(path)
  const lease = pinKnowledgeFile(path, false, true)
  try {
    if (lease.ino === undefined) {
      return
    }
    const info = lstatSync(path, { bigint: true })
    requireThat(
      info.ino === lease.ino &&
        (process.platform === 'win32' || (uid !== undefined && info.uid === BigInt(uid))),
      'unavailable'
    )
    const db = new Database(path, { fileMustExist: true, readonly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN')
      const version = requireLayout(db)
      lease.check()
      return { dev: info.dev, ino: info.ino, version }
    } finally {
      db.close()
    }
  } finally {
    lease.close()
  }
}
