import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import { readJson } from '../persisted-json'
import { readProgramLibrary } from '../program-view'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import Database from '../../sqlite/sync-database'
import { scopeKey } from '../../../shared/loupist/upgrade/compatibility'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { initializeCache } from '../asset-cache/format'
import { watchlist } from '../asset-watchlist'
import { ChatKnowledgeWorkspaceRecordSchema } from '../context/chat-knowledge-record'
import { upgradeRuns } from './execution'
import { checkDatabasePath, checkFormat, verifyCatalog } from '../sqlite-format'
import {
  investmentV1,
  investmentSchema,
  investmentId,
  recordInvestmentFormat,
  verifyInvestmentFormat
} from '../storage/investment-schema'
import { portfolioScope } from '../portfolio/ledger'
import { migrateBooks } from '../portfolio/migration'
import { convertCharts, convertTemplates, importCharts } from './investment-charts'
import { convertProcessing } from './investment-processing'

type Sources = {
  charts?: string
  watchlists?: string[]
  journals?: { owner: string; path: string }[]
  approvedBookScopes?: ReadonlySet<string>
  approvePortfolios?: () => boolean
}

function stage(path: string, apply: (db: Database) => void, create = false) {
  checkDatabasePath(path)
  const db = new Database(path, { fileMustExist: !create })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
    apply(db)
  } finally {
    db.close()
  }
}

export function upgradeExecution(path: string) {
  stage(path, upgradeRuns)
}

export function upgradeAssetCache(path: string) {
  stage(path, (db) => initializeCache(db, true))
}

export function verifyInvestmentSource(db: Database) {
  const id = db.pragma('application_id', { simple: true })
  const version = db.pragma('user_version', { simple: true })
  if (
    id === investmentId &&
    (version === formats.investment ||
      version === 5 ||
      version === 4 ||
      version === 3 ||
      version === 2)
  ) {
    const tables = verifyCatalog(db, investmentSchema, false)
    verifyInvestmentFormat(db, version)
    return tables
  }
  const partial = id === 0 && version === 0
  checkFormat(partial || (id === investmentId && version === 1))
  const tables = verifyCatalog(db, investmentV1, partial)
  if (partial) {
    const order = Object.keys(investmentV1)
    checkFormat(order.slice(0, tables.size).every((key) => tables.has(key)))
    if (tables.size < order.length) {
      for (const name of tables) {
        checkFormat(!db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())
      }
    }
  }
  return tables
}

export function save(db: Database, family: string, scope: string, version: number, body: Buffer) {
  checkFormat(Number.isSafeInteger(version) && version > 0)
  db.prepare(
    'INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(family,scope) DO UPDATE SET version=excluded.version,body=excluded.body'
  ).run(family, scope, version, body)
}

const legacyPrograms = lazyZodSchema(() =>
  z.looseObject({
    schemaVersion: z.literal(1).optional(),
    workspace: z.string().optional(),
    items: z
      .looseObject({ id: z.string().min(1), revision: z.string().min(1) })
      .array()
      .max(256)
  })
)

function convertWatch(bytes: Buffer, scope: string) {
  const value = readJson(z.looseObject({ scope: z.string() }), bytes)
  checkFormat(value.scope === scope)
  const parsed = watchlist.parse({ revision: 0, ...value })
  return Buffer.from(JSON.stringify(parsed))
}

function importWatch(db: Database, path: string) {
  const stat = lstatSync(path)
  checkFormat(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size <= 1024 * 1024 &&
      (process.platform === 'win32' || (stat.uid === process.getuid?.() && !(stat.mode & 0o077)))
  )
  const scope = basename(path, '.json')
  const bytes = readFileSync(path)
  const next = convertWatch(bytes, scope)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const proof = db.prepare("SELECT digest FROM imports WHERE family='watch' AND scope=?").get(scope)
  const prior = db.prepare("SELECT body FROM records WHERE family='watch' AND scope=?").get(scope)
  if (proof) {
    checkFormat(proof.digest === digest && prior)
    return
  }
  if (prior) {
    checkFormat(
      prior.body instanceof Uint8Array && convertWatch(Buffer.from(prior.body), scope).equals(next)
    )
  } else {
    save(db, 'watch', scope, 1, next)
  }
  db.prepare("INSERT INTO imports VALUES ('watch',?,?)").run(scope, digest)
}

function convertChat(bytes: Buffer) {
  try {
    const raw = readJson(z.looseObject({ sessions: z.unknown() }), bytes)
    if (
      !raw.sessions ||
      typeof raw.sessions !== 'object' ||
      typeof raw.worldReuseScope !== 'string' ||
      !/^[a-f0-9]{64}$/.test(raw.worldReuseScope) ||
      Object.hasOwn(raw.sessions, '__proto__')
    ) {
      return bytes
    }
    delete raw.worldReuseScope
    const result = ChatKnowledgeWorkspaceRecordSchema.safeParse(raw)
    if (result.success) {
      return Buffer.from(JSON.stringify(result.data))
    }
  } catch {
    // Preserve unreadable records for recovery. The current reader keeps them disabled.
  }
  return bytes
}

function convertPrograms(db: Database) {
  const rows = db.prepare("SELECT scope,version,body FROM records WHERE family='programs'").all()
  for (const { scope, version, body } of rows) {
    checkFormat(
      typeof scope === 'string' && typeof version === 'number' && body instanceof Uint8Array
    )
    const previous = readJson(legacyPrograms, body)
    for (const row of previous.items) {
      for (const field of [
        'background',
        'pausedDigest',
        'controllerDigest',
        'processId',
        'remoteSession',
        'connection',
        'connectionState',
        'recovery'
      ]) {
        delete row[field]
      }
      if (row.canAutoStart === false) {
        delete row.canAutoStart
      }
    }
    const converted = Buffer.from(JSON.stringify({ ...previous, schemaVersion: 2 }))
    readProgramLibrary(converted)
    save(db, 'programs', scope, version + 1, converted)
  }
}

function convertRecords(db: Database) {
  for (const { family, scope, version, body } of db
    .prepare(`SELECT family,scope,version,body FROM records
    WHERE family IN ('watch','chat_knowledge','chart_templates')`)
    .iterate()) {
    checkFormat(
      typeof family === 'string' &&
        typeof scope === 'string' &&
        typeof version === 'number' &&
        body instanceof Uint8Array
    )
    const prior = Buffer.from(body)
    const next =
      family === 'watch'
        ? convertWatch(prior, scope)
        : family === 'chart_templates'
          ? convertTemplates(prior)
          : convertChat(prior)
    if (!next.equals(prior)) {
      save(db, family, scope, version + 1, next)
    }
  }
}

export function upgradeInvestment(path: string, sources: Sources = {}) {
  const legacyCharts = new Map<string, string>()
  stage(
    path,
    (db) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const present = verifyInvestmentSource(db)
        const prior = db.pragma('user_version', { simple: true })
        if (prior === formats.investment) {
          return
        }
        for (const [name, sql] of Object.entries(investmentSchema)) {
          if (!present.has(name)) {
            db.exec(sql)
          }
        }
        if (prior === 2 || prior === 3 || prior === 4 || prior === 5) {
          db.exec("DELETE FROM imports WHERE family='investment' AND scope='*'")
        } else {
          if (sources.charts) {
            importCharts(db, sources.charts)
          }
          for (const file of sources.watchlists ?? []) {
            importWatch(db, file)
          }
          convertRecords(db)
          const approved = new Set(sources.approvedBookScopes)
          const scopes = db
            .prepare('SELECT scope FROM books UNION SELECT scope FROM proposals')
            .all()
          const pending = scopes.flatMap(({ scope }) => {
            checkFormat(typeof scope === 'string')
            return scope !== portfolioScope && !approved.has(scope) ? [scope] : []
          })
          if (
            pending.length &&
            !db
              .prepare("SELECT 1 FROM imports WHERE family='portfolio' AND scope=?")
              .get(portfolioScope) &&
            sources.approvePortfolios?.()
          ) {
            for (const scope of pending) {
              approved.add(scope)
            }
          }
          migrateBooks(db, approved)
          convertProcessing(db, sources.journals ?? [])
          convertCharts(db)
        }
        if (prior === 0 || prior === 1 || prior === 2) {
          convertPrograms(db)
        }
        if (prior === 4) {
          for (const { scope, legacy } of db
            .prepare(`SELECT scope,json_extract(CAST(body AS TEXT),'$.legacyChart') AS legacy
            FROM records WHERE family='project_data' AND json_type(CAST(body AS TEXT),'$.legacyChart') IS NOT NULL`)
            .iterate()) {
            checkFormat(
              typeof scope === 'string' &&
                scopeKey.test(scope) &&
                typeof legacy === 'string' &&
                scopeKey.test(legacy)
            )
            legacyCharts.set(scope, legacy)
          }
          db.exec(`UPDATE records SET body=CAST(json_remove(CAST(body AS TEXT),'$.legacyChart') AS BLOB),version=version+1
             WHERE family='project_data' AND json_type(CAST(body AS TEXT),'$.legacyChart') IS NOT NULL`)
        }
        if (prior !== 5) {
          db.exec("DELETE FROM changes WHERE family IS NOT 'portfolio'")
        }
        recordInvestmentFormat(db)
        db.exec(`PRAGMA application_id=${investmentId}; PRAGMA user_version=${formats.investment}`)
        verifyInvestmentSource(db)
        checkFormat(!db.prepare('PRAGMA foreign_key_check').get())
        db.exec('COMMIT')
      } finally {
        if (db.isTransaction) {
          db.exec('ROLLBACK')
        }
      }
    },
    true
  )
  return legacyCharts
}
