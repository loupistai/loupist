import { migrateBooks } from '../portfolio/migration'
import { ledgerSchema, runBooks } from '../portfolio/ledger'
import { createHash } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { secure, present } from './profile-files'
import { isTransientSqliteContention } from '../../sqlite/sqlite-read-failure'
import Database, { isSqliteAvailable } from '../../sqlite/sync-database'
import {
  checkDatabasePath,
  checkFormat,
  initializeFormat,
  openAfterCreation
} from '../sqlite-format'
import { pinKnowledgeFile } from '../knowledge-files'
import type { ChartStore } from '../chart-store'
import { chartReply } from '../chart-receipt'
import type { Request, Reply, Row } from './protocol'
import { chartAndRecordTables } from './table-schema'

const schema = {
  ...chartAndRecordTables,
  imports:
    'CREATE TABLE imports(family TEXT, scope TEXT, digest TEXT NOT NULL, PRIMARY KEY(family,scope)) STRICT',
  ...ledgerSchema
}
async function importCharts(db: Database, directory: string) {
  if (db.prepare("SELECT 1 FROM imports WHERE family='charts'").get()) {
    return
  }
  const path = join(directory, 'charts-v1.sqlite')
  checkDatabasePath(path)
  const legacy = (await present(path))
    ? new Database(path, { readonly: true, fileMustExist: true })
    : null
  try {
    legacy?.exec('PRAGMA trusted_schema=OFF; BEGIN')
    db.exec('BEGIN IMMEDIATE')
    if (!db.prepare("SELECT 1 FROM imports WHERE family='charts'").get()) {
      const hash = createHash('sha256')
      if (legacy) {
        checkFormat(legacy.pragma('integrity_check(1)', { simple: true }) === 'ok')
        for (const name of ['charts', 'tails', 'citations'] as const) {
          const definition = legacy
            .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
            .get(name)
          checkFormat(definition?.sql === schema[name])
          const insert = db.prepare(
            `INSERT INTO ${name} VALUES (${name === 'citations' ? '?,?,?,?' : '?,?,?'})`
          )
          for (const row of legacy.prepare(`SELECT * FROM ${name}`).iterate()) {
            const { scope, id, data, revision } = row
            checkFormat(
              typeof scope === 'string' && typeof id === 'string' && typeof data === 'string'
            )
            const value = JSON.parse(data)
            checkFormat(
              name === 'charts'
                ? value.objectRef.id === id && Array.isArray(value.bars)
                : name === 'tails'
                  ? value.last && Number.isSafeInteger(value.cursor)
                  : value.id === revision
            )
            hash.update(JSON.stringify(row))
            if (name === 'citations') {
              insert.run(scope, id, String(revision), data)
            } else {
              insert.run(scope, id, data)
            }
          }
        }
        checkFormat(
          !db
            .prepare('SELECT 1 FROM tails LEFT JOIN charts USING(scope,id) WHERE charts.id IS NULL')
            .get()
        )
      }
      db.prepare("INSERT INTO imports VALUES ('charts','*',?)").run(hash.digest('hex'))
    }
    db.exec('COMMIT')
  } finally {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    legacy?.close()
  }
}

// Concurrent journal-mode upgrades can return SQLITE_BUSY without invoking the busy handler.
async function enableWal(db: Database) {
  const deadline = performance.now() + 5000
  for (let ms = 1; ; ms = Math.min(ms * 2, 128)) {
    try {
      checkFormat(db.pragma('journal_mode=WAL', { simple: true }) === 'wal')
      return
    } catch (error) {
      if (!isTransientSqliteContention(error) || performance.now() >= deadline) {
        throw error
      }
      await delay(ms)
    }
  }
}

export async function openProfileDatabase(
  directory: string,
  purpose: { ChartStore: typeof ChartStore } | 'journal'
) {
  checkFormat(
    isSqliteAvailable() && isAbsolute(directory) && (await realpath(directory)) === directory
  )
  await secure(directory, 'directory')
  const path = join(directory, 'loupist.sqlite')
  await openAfterCreation(path, () => checkDatabasePath(path), { wal: true })
  if (!(await present(path))) {
    try {
      await (await open(path, 'wx', 0o600)).close()
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error
      }
    }
  }
  await secure(path, 'database')
  const sides = async () => {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try {
        await secure(path + suffix, 'sidecar')
      } catch (error) {
        // The last SQLite connection can unlink a sidecar during inspection.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          throw error
        }
      }
    }
  }
  await sides()
  const lease = purpose === 'journal' ? pinKnowledgeFile(path) : undefined
  let db: Database | undefined
  try {
    db = new Database(path, { fileMustExist: true, timeout: 5000 })
    initializeFormat(db, { application: 0x4c505354, schema, verify: () => {} })
    db.exec('PRAGMA foreign_keys=ON')
    await enableWal(db)
    await sides()
    let charts: ChartStore | undefined
    if (purpose !== 'journal') {
      await importCharts(db, directory)
      migrateBooks(db)
      charts = new purpose.ChartStore(db)
    }
    lease?.check()
    return new ProfileDatabase(db, charts, lease)
  } catch (error) {
    try {
      db?.close()
    } finally {
      lease?.close()
    }
    throw error
  }
}
class ProfileDatabase {
  private schemaVersion: unknown
  constructor(
    private db: Database,
    private charts: ChartStore | undefined,
    private lease?: ReturnType<typeof pinKnowledgeFile>
  ) {
    this.schemaVersion = db.pragma('schema_version', { simple: true })
  }
  close() {
    try {
      this.db.close()
    } finally {
      this.lease?.close()
    }
  }
  withJournalSnapshot<T>(scope: string, consume: (bytes: Buffer | null, version: number) => T): T {
    checkFormat(this.lease)
    this.lease.check()
    this.db.exec('BEGIN')
    try {
      const row = this.run({ id: 0, op: 'read', family: 'journal', scope }).row
      checkFormat(row)
      this.lease?.check()
      return consume(row.body ? Buffer.from(row.body) : null, row.version)
    } finally {
      this.db.exec('ROLLBACK')
    }
  }
  private version({ family, scope }: Row) {
    return Number(
      this.db.prepare('SELECT version FROM records WHERE family=? AND scope=?').get(family, scope)
        ?.version ?? 0
    )
  }
  run(
    request: Exclude<Request, { op: 'close' | 'lens' }>,
    live?: () => void,
    archive?: ReadonlyMap<string, Buffer>
  ): Reply {
    const { id } = request
    const check = () => {
      this.lease?.check()
      checkFormat(
        this.db.pragma('schema_version', { simple: true }) === this.schemaVersion &&
          this.db.pragma('application_id', { simple: true }) === 0x4c505354 &&
          this.db.pragma('user_version', { simple: true }) === 1
      )
      live?.()
      if (request.cancelled && Atomics.load(request.cancelled, 0)) {
        throw new Error('denied')
      }
    }
    check()
    if (request.op === 'programWorkspaces') {
      const workspaces = this.db
        .prepare(
          "SELECT DISTINCT json_extract(CAST(body AS TEXT),'$.workspace') AS workspace FROM records WHERE family='programs' AND json_array_length(CAST(body AS TEXT),'$.items')>0"
        )
        .all()
        .map((row) => String(row.workspace))
      return { id, workspaces }
    }
    const { scope } = request
    if (request.op === 'books') {
      return { id, books: runBooks(this.db, request, check) }
    }
    if (request.op === 'watchCharts') {
      checkFormat(this.charts)
      return { id, chart: { objects: [], summaries: this.charts.watchCharts(scope, request.ids) } }
    }
    if (request.op === 'chart') {
      checkFormat(this.charts)
      const chart = this.charts.run(
        scope,
        request.request,
        request.author,
        check,
        request.legacyScope
      )
      return { id, chart: chartReply(chart, request.request.command, request.author) }
    }
    const { db } = this
    const { family } = request
    if (request.op === 'read') {
      const row = db
        .prepare('SELECT version,body FROM records WHERE family=? AND scope=?')
        .get(family, scope)
      if (!row) {
        return { id, row: { version: 0, body: null } }
      }
      checkFormat(row.body instanceof Uint8Array)
      return { id, row: { version: Number(row.version), body: row.body } }
    }
    const { body, expected, guard } = request
    checkFormat(body.length <= 32 * 1024 * 1024)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (this.version(request) !== expected || (guard && this.version(guard) !== guard.version)) {
        throw new Error('conflict')
      }
      const version = expected + 1
      if (archive?.size) {
        checkFormat(family === 'journal')
        const insert = db.prepare("INSERT OR REPLACE INTO records VALUES ('journal',?,1,?)")
        for (const [key, bytes] of archive) {
          insert.run(key, bytes)
        }
      }
      if (request.legacy) {
        db.prepare('INSERT INTO imports VALUES (?,?,?)').run(
          family,
          scope,
          createHash('sha256').update(body).digest('hex')
        )
      }
      db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)').run(
        family,
        scope,
        version,
        body
      )
      db.prepare('INSERT INTO changes(family,scope,version) VALUES (?,?,?)').run(
        family,
        scope,
        version
      )
      check()
      db.exec('COMMIT')
      return { id, row: { version, body: null } }
    } finally {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
    }
  }
}
