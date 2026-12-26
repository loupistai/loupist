import { readJson } from '../persisted-json'
import { z } from 'zod'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import type Database from '../../sqlite/sync-database'
import { key, requireThat } from '../contract'
import { route } from './contract'

const hash = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))
export const preference = lazyZodSchema(() =>
  z.strictObject({
    route,
    stamp: hash,
    configuration: hash
  })
)
export const status = lazyZodSchema(() =>
  z.enum(['unknown', 'no_evidence', 'completed', 'failed', 'cancelled'])
)
export const receipt = lazyZodSchema(() =>
  z.strictObject({
    requestId: z.uuidv4(),
    runId: z.uuidv4(),
    digest: hash,
    caller: hash,
    subject: hash.optional(),
    revision: hash,
    status,
    closed: z.literal(true).optional(),
    proposal: hash.optional(),
    automatic: preference.optional()
  })
)
type Receipt = z.infer<typeof receipt>
const settings = lazyZodSchema(() =>
  z
    .strictObject({
      owner: hash,
      generation: z.int().positive(),
      mode: z.enum(['unset', 'chat', 'model']),
      preference: preference.nullable(),
      backgroundGrant: z.boolean(),
      latest: z.uuidv4().nullable()
    })
    .refine(
      (s) => (s.mode === 'model') === !!s.preference && (!s.backgroundGrant || !!s.preference)
    )
)
type Settings = z.infer<typeof settings>

export function writeSettings(db: Database, input: Settings) {
  const state = settings.parse(input)
  const { owner, generation, mode, preference: model, backgroundGrant, latest } = state
  db.prepare(`INSERT INTO processing_settings VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation,mode=excluded.mode,
    route=excluded.route,configuration=excluded.configuration,stamp=excluded.stamp,
    backgroundGrant=excluded.backgroundGrant,latest=excluded.latest,digest=excluded.digest`).run(
    owner,
    generation,
    mode,
    model ? JSON.stringify(model.route) : null,
    model?.configuration ?? null,
    model?.stamp ?? null,
    Number(backgroundGrant),
    latest,
    formats.processing,
    key('processing.settings.v3', state)
  )
}

export function readSettings(db: Database, owner: string): Settings {
  const row = db.prepare('SELECT * FROM processing_settings WHERE owner=?').get(owner)
  if (!row) {
    requireThat(
      !db.prepare('SELECT 1 FROM processing_keys WHERE scope=?').get(owner),
      'unsupported'
    )
    return {
      owner,
      generation: 1,
      mode: 'unset',
      preference: null,
      backgroundGrant: false,
      latest: null
    }
  }
  const state = settings.parse({
    owner,
    generation: row.generation,
    mode: row.mode,
    latest: row.latest,
    preference:
      row.route === null
        ? null
        : {
            route: readJson(route, row.route, 'unsupported'),
            stamp: row.stamp,
            configuration: row.configuration
          },
    backgroundGrant: row.backgroundGrant === 1
  })
  requireThat(
    row.codec === formats.processing && row.digest === key('processing.settings.v3', state),
    'unsupported'
  )
  return state
}

export function writeReceipt(db: Database, owner: string, input: Receipt, finish = false) {
  const row = receipt.parse(input)
  requireThat((row.status === 'completed') === !!row.proposal, 'unsupported')
  const body = JSON.stringify(row)
  const digest = key('processing.receipt.v3', owner, body)
  if (finish) {
    const result = db
      .prepare(
        'UPDATE processing_receipts SET body=?,digest=? WHERE owner=? AND run=? AND request=?'
      )
      .run(body, digest, owner, row.runId, row.requestId)
    requireThat(result.changes === 1, 'stale')
  } else {
    db.prepare('INSERT INTO processing_receipts VALUES(?,?,?,?,?)').run(
      owner,
      row.runId,
      row.requestId,
      body,
      digest
    )
  }
}

export function readReceipt(db: Database, owner: string, run?: string | null): Receipt | undefined {
  if (!run) {
    return
  }
  const row = db
    .prepare('SELECT request,body,digest FROM processing_receipts WHERE owner=? AND run=?')
    .get(owner, run)
  return row && decodeReceipt(owner, run, row)
}

export function readReceipts(db: Database, owner: string, runs: string[]) {
  const rows = db
    .prepare(`SELECT run,request,body,digest FROM processing_receipts
    WHERE owner=? AND run IN (SELECT value FROM json_each(?))`)
    .all(owner, JSON.stringify(runs))
  const receipts = new Map<string, Receipt>()
  for (const row of rows) {
    requireThat(typeof row.run === 'string', 'unsupported')
    receipts.set(row.run, decodeReceipt(owner, row.run, row))
  }
  return receipts
}

function decodeReceipt(owner: string, run: string, row: SqliteRow): Receipt {
  requireThat(
    typeof row.body === 'string' && key('processing.receipt.v3', owner, row.body) === row.digest,
    'unsupported'
  )
  const parsed = receipt.parse(JSON.parse(row.body))
  requireThat(
    parsed.runId === run &&
      parsed.requestId === row.request &&
      (parsed.status === 'completed') === !!parsed.proposal,
    'unsupported'
  )
  return parsed
}

export function preventReplay(db: Database, owner: string, request: string, run: string) {
  requireThat(
    !db
      .prepare('SELECT 1 FROM processing_receipts WHERE owner=? AND (request=? OR run=?)')
      .get(owner, request, run) &&
      !db
        .prepare('SELECT 1 FROM processing_keys WHERE scope IN (?,?)')
        .get(
          key('processing.request.index', owner, request),
          key('processing.run.index', owner, run)
        ),
    'conflict'
  )
}
