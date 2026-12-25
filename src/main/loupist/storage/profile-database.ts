import { profilePathMatches } from '../profile-path'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import formats from '../../../shared/loupist/upgrade/formats.json'
import {
  investmentSchema,
  investmentId,
  recordInvestmentFormat,
  verifyInvestmentFormat
} from './investment-schema'
import { runBooks } from '../portfolio/ledger'
import { open } from 'node:fs/promises'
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
import { recordFamilies, type Request, type Reply, type Row } from './protocol'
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
  purpose: { ChartStore: typeof ChartStore } | 'journal',
  pin: boolean
) {
  checkFormat(isSqliteAvailable())
  if (!isAbsolute(directory) || !(await profilePathMatches(directory, 'profile-database'))) {
    throw new LoupistDomainError('Storage unavailable', 'storage_unavailable')
  }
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
  const lease = pin ? pinKnowledgeFile(path) : undefined
  let db: Database | undefined
  try {
    db = new Database(path, { fileMustExist: true, timeout: 5000 })
    initializeFormat(db, {
      application: investmentId,
      version: formats.investment,
      schema: investmentSchema,
      verify(db, present) {
        if (present.size) {
          verifyInvestmentFormat(db)
        }
      },
      create: recordInvestmentFormat
    })
    db.exec('PRAGMA foreign_keys=ON')
    await enableWal(db)
    await sides()
    let charts: ChartStore | undefined
    if (purpose !== 'journal') {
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
  private check() {
    this.lease?.check()
    checkFormat(
      this.db.pragma('schema_version', { simple: true }) === this.schemaVersion &&
        this.db.pragma('application_id', { simple: true }) === investmentId &&
        this.db.pragma('user_version', { simple: true }) === formats.investment
    )
  }
  processingTransaction<T>(write: boolean, action: (db: Database) => T): T {
    checkFormat(this.lease)
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      this.check()
      const result = action(this.db)
      this.check()
      this.db.exec('COMMIT')
      return result
    } finally {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
    }
  }
  private version({ family, scope }: Row) {
    return Number(
      this.db.prepare('SELECT version FROM records WHERE family=? AND scope=?').get(family, scope)
        ?.version ?? 0
    )
  }
  run(
    request: Exclude<
      Request,
      {
        op:
          | 'close'
          | 'chartSignals'
          | 'chartSignalsWarm'
          | 'lens'
          | 'curation'
          | 'assets'
          | 'knowledge'
          | 'releaseKnowledge'
      }
    >,
    live?: () => void
  ): Reply {
    const { id } = request
    const check = () => {
      this.check()
      live?.()
      if (request.cancelled && Atomics.load(request.cancelled, 0)) {
        throw new LoupistDomainError('denied')
      }
    }
    check()
    if (request.op === 'programWorkspaces') {
      const workspaces = this.db
        .prepare(
          `SELECT DISTINCT r.scope, coalesce(json_extract(b.value,'$.workspace'),
            json_extract(CAST(r.body AS TEXT),'$.workspace')) AS workspace
          FROM records r, json_each(CAST(r.body AS TEXT),'$.items') i
          LEFT JOIN json_each(CAST(r.body AS TEXT),'$.bindings') b ON b.key=json_extract(i.value,'$.id')
          WHERE family='programs' AND (?=0 OR
            (json_extract(i.value,'$.background')=1 AND json_type(i.value,'$.approvedDigest')='text'))`
        )
        .all(request.backgroundOnly ? 1 : 0)
        .map((row) => ({ workspace: String(row.workspace), scope: String(row.scope) }))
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
      const chart = this.charts.run(scope, request.request, request.author, check)
      return { id, chart: chartReply(chart, request.request.command, request.author) }
    }
    const { db } = this
    const { family } = request
    checkFormat(recordFamilies.includes(family))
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
    checkFormat(family !== 'project_data')
    const { body, expected, guard } = request
    checkFormat(!guard || recordFamilies.includes(guard.family))
    checkFormat(body.length <= (family === 'world_imports' ? 128 : 32) * 1024 * 1024)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (this.version(request) !== expected || (guard && this.version(guard) !== guard.version)) {
        throw new LoupistDomainError('conflict')
      }
      const version = expected + 1
      db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)').run(
        family,
        scope,
        version,
        body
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
