import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { closeIssuers, issuerEntries } from './issuers'
import { openCache } from './open-cache'
import type Database from '../../sqlite/sync-database'
import { profileFolder } from '../profile-folders'
import { initializeFormat } from '../sqlite-format'
import { decode, initializeCache } from './format'
import type { Operation, Reply, Stored, HintOperation, LocalHint } from './store'

async function connect(directory: string, hints = false) {
  return openCache(directory, hints ? 'identity-hints-v1.sqlite' : 'openfigi-v3.sqlite', (db) => {
    if (hints) {
      initializeFormat(db, {
        version: 1,
        application: 0x4c484e54,
        schema: {
          hints:
            'CREATE TABLE hints(scope TEXT NOT NULL, source TEXT NOT NULL, mic TEXT NOT NULL, ticker TEXT NOT NULL, name TEXT NOT NULL, figi TEXT, isin TEXT, expires INTEGER NOT NULL, PRIMARY KEY(scope,source,mic,ticker,name)) STRICT',
          budget:
            'CREATE TABLE budget(bucket TEXT PRIMARY KEY,tokens REAL NOT NULL,updated INTEGER NOT NULL,cooldown INTEGER NOT NULL) STRICT'
        },
        verify: () => {}
      })
      db.pragma('journal_mode=WAL')
    } else {
      initializeCache(db)
    }
  })
}

function digest(query: string) {
  return createHash('sha256').update(query).digest()
}

function execute(
  db: Database,
  input: Exclude<Operation, HintOperation | { op: 'issuers' }> & { cancelled?: Int32Array },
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
        const [first, ...rest] = rows
        return first?.kind === 'evicted'
          ? { rows: rest.map(decode), evicted: Number(first.revision) }
          : { rows: rows.map(decode), evicted: undefined }
      })
      return []
    } finally {
      db.exec('ROLLBACK')
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const written: Stored[] = []
    // Independent jobs keep their position even when another writer won that key.
    const batch: Reply['batch'] = input.independent ? [] : undefined
    for (const { query, observation, expected } of input.updates) {
      const key = digest(query)
      const head = latest.get(scope, query, scope, key)
      if (
        expected !== undefined &&
        (expected !== (head?.revision ?? 0) || (head && observation.at < Number(head.at)))
      ) {
        if (batch) {
          batch.push({ rows: [] })
          continue
        }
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
            SELECT revision FROM observations WHERE scope=? AND kind='miss' ORDER BY revision DESC LIMIT -1 OFFSET 2048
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
      if (batch) {
        batch.push({ rows: [row] })
      } else {
        written.push(row)
      }
    }
    // The main thread can revoke a queued delivery even while SQLite is waiting on a lock.
    if (input.cancelled && Atomics.load(input.cancelled, 0)) {
      db.exec('ROLLBACK')
      return []
    }
    db.exec('COMMIT')
    reply.batch = batch
    return written
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

function hints(db: Database, input: HintOperation, cancelled?: Int32Array) {
  const now = Date.now()
  if (input.bucket) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db.prepare('SELECT * FROM budget WHERE bucket=?').get(input.bucket)
      const interval = input.bucket.endsWith('/search') ? 15000 : 4000
      const tokens = Math.min(
        2,
        Number(row?.tokens ?? 2) + Math.max(0, now - Number(row?.updated ?? now)) / interval
      )
      const cooldown = Math.max(Number(row?.cooldown ?? 0), input.cooldown ?? 0)
      const retryAt =
        cooldown > now
          ? cooldown
          : tokens < 1
            ? now + Math.ceil((1 - tokens) * interval)
            : undefined
      db.prepare('INSERT OR REPLACE INTO budget VALUES (?,?,?,?)').run(
        input.bucket,
        retryAt || input.cooldown ? tokens : tokens - 1,
        now,
        cooldown
      )
      db.exec('COMMIT')
      return { retryAt }
    } finally {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
    }
  }
  if (input.items) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const insert = db.prepare('INSERT OR REPLACE INTO hints VALUES(?,?,?,?,?,?,?,?)')
      db.prepare('DELETE FROM hints WHERE expires<=?').run(now)
      for (const h of input.items) {
        insert.run(
          input.scope,
          h.source,
          h.mic,
          h.ticker,
          h.name,
          h.figi ?? null,
          h.isin ?? null,
          now + (h.figi ? 86400000 : 30 * 86400000)
        )
      }
      if (cancelled && Atomics.load(cancelled, 0)) {
        throw new Error('Cancelled')
      }
      db.exec('COMMIT')
      return {}
    } finally {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
    }
  }
  const rows = db
    .prepare(
      'SELECT name,ticker,mic,source,figi,isin FROM hints WHERE scope=? AND expires>? ORDER BY expires DESC LIMIT 2048'
    )
    .all(input.scope, now)
  return {
    hints: rows.map(
      (r) =>
        ({
          name: String(r.name),
          ticker: String(r.ticker),
          mic: String(r.mic),
          source: String(r.source),
          figi: r.figi ? String(r.figi) : undefined,
          isin: r.isin ? String(r.isin) : undefined
        }) satisfies LocalHint
    )
  }
}

export function assetDatabase(directory: string) {
  let db: Database | undefined
  let hintsDb: Database | undefined
  return {
    async run(input: Operation, cancelled?: Int32Array) {
      if (input.op === 'issuers') {
        return { rows: [], batch: undefined, issuers: await issuerEntries(input.terms) }
      }
      if (input.op === 'hints') {
        if (!hintsDb && !input.bucket && !input.items) {
          const path = join(
            profileFolder(directory, 'loupist-asset-cache'),
            'identity-hints-v1.sqlite'
          )
          try {
            await lstat(path)
          } catch (e) {
            if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
              return { rows: [], batch: undefined, hints: [] }
            }
            throw e
          }
        }
        hintsDb ??= await connect(directory, true)
        return { rows: [], batch: undefined, ...hints(hintsDb, input, cancelled) }
      }
      db ??= await connect(directory)
      const reply: Reply = { id: 0 }
      const rows = execute(db, { ...input, cancelled }, reply)
      return { rows, batch: reply.batch }
    },
    close() {
      closeIssuers()
      hintsDb?.close()
      hintsDb = undefined
      db?.close()
      db = undefined
    }
  }
}
