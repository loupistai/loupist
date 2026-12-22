import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { hardenWindowsCredentialPath } from '../../../shared/secure-storage/windows-credential-file-io'
import Database from '../../sqlite/sync-database'
import { profileFolder } from '../profile-folders'
import { checkDatabasePath } from '../sqlite-format'
import { decode, initializeCache } from './format'
import type { Operation, Reply, Request, Stored } from './store'

async function secure(path: string, directory: boolean) {
  const stat = await lstat(path)
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw new Error('Unsafe asset cache path')
  }
  if (process.platform === 'win32') {
    if (!(await hardenWindowsCredentialPath(path, directory))) {
      throw new Error('Asset cache permissions unavailable')
    }
  } else {
    await chmod(path, directory ? 0o700 : 0o600)
  }
}

async function connect(directory: string) {
  if (!isAbsolute(directory)) {
    throw new Error('Missing profile directory')
  }
  const folder = profileFolder(directory, 'loupist-asset-cache')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await secure(folder, true)
  const path = join(folder, 'openfigi-v3.sqlite')
  checkDatabasePath(path)
  try {
    const file = await open(path, 'wx', 0o600)
    await file.close()
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error
    }
  }
  await secure(path, false)
  const db = new Database(path, { fileMustExist: true })
  try {
    initializeCache(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function digest(query: string) {
  return createHash('sha256').update(query).digest()
}

function execute(
  db: Database,
  input: Operation & { cancelled?: Int32Array },
  reply: Reply
): Stored[] {
  const { scope } = input
  const columns = 'revision,kind,at,until,raw'
  if (input.op === 'history') {
    return db
      .prepare(`SELECT ${columns} FROM observations WHERE scope=? AND query=? AND revision<?
      ORDER BY revision DESC LIMIT 5`)
      .all(scope, input.query, input.before)
      .map(decode)
  }
  // Read the eviction fence and the retained evidence in the same SQLite snapshot.
  const latest = db.prepare(`
    SELECT ${columns} FROM observations WHERE scope=? AND query=?
    UNION ALL
    SELECT revision,'evicted',at,at,NULL FROM evicted_heads WHERE scope=? AND digest=?
    ORDER BY revision DESC LIMIT 2
  `)
  if (input.op === 'readBatch') {
    db.exec('BEGIN')
    try {
      reply.batch = input.queries.map((query) => {
        const rows = latest.all(scope, query, scope, digest(query))
        const evicted = rows[0]?.kind === 'evicted' ? Number(rows.shift()!.revision) : undefined
        return { rows: rows.map(decode), evicted }
      })
      return []
    } finally {
      db.exec('ROLLBACK')
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const written: Stored[] = []
    for (const { query, observation, expected } of input.updates) {
      const key = digest(query)
      const head = latest.get(scope, query, scope, key)
      if (
        expected !== undefined &&
        (expected !== (head?.revision ?? 0) || (head && observation.at < Number(head.at)))
      ) {
        db.exec('ROLLBACK')
        return []
      }
      if (head?.kind === 'evicted') {
        db.prepare('DELETE FROM evicted_heads WHERE scope=? AND digest=?').run(scope, key)
      }
      const { kind, at, until, raw } = observation
      // A later miss may expire or be evicted. The superseded evidence must stay stale.
      if (kind === 'miss' && head?.kind === 'candidates') {
        db.prepare('UPDATE observations SET until=min(until,?) WHERE scope=? AND revision=?').run(
          at,
          scope,
          head.revision
        )
      }
      const [row] = db
        .prepare(`
        INSERT INTO observations(scope,revision,query,kind,at,until,raw)
        VALUES(?, (SELECT coalesce(max(revision),0)+1 FROM observations WHERE scope=?), ?,?,?,?,?)
        RETURNING ${columns}
      `)
        .all(scope, scope, query, kind, at, until, raw)
        .map(decode)
      db.prepare(
        "DELETE FROM observations WHERE scope=? AND query=? AND kind='miss' AND revision<?"
      ).run(scope, query, row.revision)
      if (kind === 'miss') {
        const evicted = db
          .prepare(`
          DELETE FROM observations WHERE scope=? AND revision IN (
            SELECT revision FROM observations WHERE scope=? AND kind='miss' ORDER BY revision DESC LIMIT -1 OFFSET 256
          ) RETURNING query,revision,at
        `)
          .all(scope, scope)
        for (const removed of evicted) {
          db.prepare('INSERT INTO evicted_heads(scope,digest,revision,at) VALUES(?,?,?,?)').run(
            scope,
            digest(String(removed.query)),
            removed.revision,
            removed.at
          )
        }
      }
      written.push(row)
    }
    // The main thread can revoke a queued delivery even while SQLite is waiting on a lock.
    if (input.cancelled && Atomics.load(input.cancelled, 0)) {
      db.exec('ROLLBACK')
      return []
    }
    db.exec('COMMIT')
    return written
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

const port = parentPort
if (port) {
  let owner: Promise<Database> | undefined
  port.on('message', async (request: Request) => {
    const reply: Reply = { id: request.id }
    try {
      if (request.op === 'close') {
        const db = await owner
        owner = undefined
        db?.close()
        reply.rows = []
      } else {
        owner ??= connect(workerData.directory).catch((error) => {
          owner = undefined
          throw error
        })
        reply.rows = execute(await owner, request, reply)
      }
    } catch {
      // Never send database paths or query text to a caller on failure.
    }
    port.postMessage(reply)
  })
  port.once('close', () => {
    void owner?.then(
      (db) => db.close(),
      () => {}
    )
  })
}
