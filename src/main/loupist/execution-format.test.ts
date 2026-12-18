import { upgradeExecution } from './upgrade/investment'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import Database from '../sqlite/sync-database'
import { key, owner } from './contract'
import { initializeExecution } from './execution-format'
import { openAfterCreation } from './sqlite-format'
import { applyReceiptRequest, Receipts, runReceipt, type Run } from './receipts'

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'execution-format-'))
  file = join(dir, 'receipts.db')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const runs = `CREATE TABLE runs(owner TEXT NOT NULL, request TEXT NOT NULL, run TEXT NOT NULL,
  stop TEXT, receipt TEXT NOT NULL, PRIMARY KEY(owner,request), UNIQUE(owner,run), UNIQUE(owner,stop));`
const legacy = `${runs}
  CREATE TABLE rule_state(rule TEXT PRIMARY KEY, state TEXT NOT NULL);
  CREATE TABLE occurrences(request TEXT PRIMARY KEY NOT NULL, rule TEXT NOT NULL, seq INTEGER NOT NULL,
    reason TEXT NOT NULL, run TEXT);
  CREATE TABLE activations(run TEXT PRIMARY KEY, rule TEXT NOT NULL, target TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('unknown','running','settled')));
  CREATE INDEX active_targets ON activations(target,state);`

test('a full disk rolls back adoption and retry replays the same pending run and occurrence', async () => {
  const principal = { hostId: 'h', projectId: 'p', workspaceId: 'w', viewerId: 'u', callerKey: 'c' }
  const scope = key('owner', owner(principal))
  const original: Run = {
    version: 1,
    runId: '04d7bd58-5f64-45df-aec3-ed255881c303',
    requestId: 'once',
    digest: 'a'.repeat(64),
    agent: 'codex',
    status: 'unknown',
    revision: 1,
    chat: {
      sessionId: 's',
      epoch: 'e',
      fence: 1,
      operationId: 'op',
      fingerprint: 'b'.repeat(64),
      commandFingerprint: 'c'.repeat(64)
    }
  }
  const target = { kind: 'program', targetId: 't', targetVersion: 'v' } as const
  const rule = key('rule', owner(principal), 'rule', 1, 'src', 'event', 'v', 1)
  const db = new Database(file)
  db.exec(legacy)
  db.prepare('INSERT INTO runs VALUES(?,?,?,NULL,?)').run(
    scope,
    'once',
    original.runId,
    JSON.stringify(original)
  )
  db.prepare('INSERT INTO rule_state VALUES(?,?)').run(
    rule,
    JSON.stringify({ seq: 1, at: 1, armed: false, blocked: false, until: 1, since: 1 })
  )
  db.prepare("INSERT INTO activations VALUES('event-run',?,?,'unknown')").run(
    rule,
    key('target', owner(principal), target)
  )
  db.prepare("INSERT INTO occurrences VALUES(?,?,1,'reserved','event-run')").run(
    key('activation', rule, 'event-id', target),
    rule
  )
  const before = readFileSync(file)
  db.exec(`PRAGMA max_page_count=${Number(db.pragma('page_count', { simple: true })) + 3}`)
  expect(() => initializeExecution(db, (value) => runReceipt.parse(value), true)).toThrow()
  db.close()
  expect(readFileSync(file).equals(before)).toBe(true)
  refused()
  upgradeExecution(file)
  const store = new Receipts(file)
  try {
    const result = applyReceiptRequest(store, {
      id: 1,
      scope,
      sessionId: 's',
      epoch: 'e',
      fence: 1,
      agent: 'codex',
      op: { kind: 'reserve', run: { ...original, runId: 'another' } }
    })
    expect(result).toEqual({ run: original })
    store.transaction((db) => {
      expect(db.pragma('application_id', { simple: true })).toBe(0x41494552)
      expect(db.pragma('user_version', { simple: true })).toBe(1)
      expect(db.prepare('SELECT count(*) AS n FROM rule_state').get()?.n).toBe(1)
      expect(db.prepare('SELECT count(*) AS n FROM activations').get()?.n).toBe(1)
      expect(db.prepare('SELECT count(*) AS n FROM occurrences').get()?.n).toBe(1)
      expect(db.prepare('SELECT count(*) AS n FROM runs').get()?.n).toBe(1)
    })
  } finally {
    store.close()
  }
})

test('accepts a stopped initial installer, refuses damage once marked', () => {
  const db = new Database(file)
  db.exec(runs)
  db.close()
  upgradeExecution(file)
  const store = new Receipts(file)
  store.transaction((db) => db.exec('DROP TABLE knowledge_resolution_versions'))
  store.close()
  refused()
})

function refused() {
  const before = readFileSync(file)
  expect(() => new Receipts(file).close()).toThrow()
  expect(readFileSync(file).equals(before)).toBe(true)
}

test.each([
  'PRAGMA application_id=0x41494552; PRAGMA user_version=2',
  'PRAGMA application_id=0x41494531; PRAGMA user_version=1',
  'PRAGMA user_version=1',
  'CREATE TABLE notes(body TEXT)',
  legacy.replace('UNIQUE(owner,stop)', 'UNIQUE(stop)'),
  `${legacy}INSERT INTO runs VALUES('owner','r','run',NULL,'{"version":2}')`,
  `${legacy}CREATE VIEW extra AS SELECT request FROM runs`,
  `${legacy}CREATE TABLE knowledge_stages(owner TEXT)`
])('leaves unsupported input untouched (%#)', (sql) => {
  const db = new Database(file)
  db.exec(sql)
  db.close()
  refused()
})

test('leaves unowned SQLite recovery data untouched', () => {
  const journal = `${file}-journal`
  writeFileSync(journal, 'unrecovered')
  expect(() => new Receipts(file).close()).toThrow()
  expect(existsSync(file)).toBe(false)
  expect(readFileSync(journal, 'utf8')).toBe('unrecovered')
})

test('a concurrent first open waits for the original writer to commit its header', async () => {
  const writer = new Database(file)
  try {
    writer.exec('BEGIN IMMEDIATE')
    writer.exec('PRAGMA application_id=0x41494552; PRAGMA user_version=1')
    const sample = join(dir, 'template.db')
    new Receipts(sample).close()
    const template = new Database(sample)
    for (const row of template
      .prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL')
      .iterate()) {
      writer.exec(String(row.sql))
    }
    template.close()
    expect(readFileSync(file).length).toBe(0)
    expect(existsSync(`${file}-journal`)).toBe(true)
    const pending = openAfterCreation(file, () => new Receipts(file))
    writer.exec('COMMIT')
    const store = await pending
    try {
      expect(store.transaction((db) => db.pragma('application_id', { simple: true }))).toBe(
        0x41494552
      )
    } finally {
      store.close()
    }
  } finally {
    writer.close()
  }
})

test('an abandoned journal cannot authorize opening an empty database', async () => {
  writeFileSync(file, '')
  writeFileSync(`${file}-journal`, 'unrecovered')
  await expect(openAfterCreation(file, () => new Receipts(file))).rejects.toThrow(
    'Unsupported or damaged database'
  )
  expect(readFileSync(file).length).toBe(0)
  expect(readFileSync(`${file}-journal`, 'utf8')).toBe('unrecovered')
})

test('never recreates a corrupt file', () => {
  writeFileSync(file, 'damaged')
  refused()
})
