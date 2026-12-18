import { createHash } from 'node:crypto'
import { z } from 'zod'
import type Database from '../../sqlite/sync-database'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { key } from '../contract'
import { checkFormat } from '../sqlite-format'
import { stripRouteCatalog } from '../processing/contract'
import { preference, receipt, status, writeSettings, writeReceipt } from '../processing/store'
import { readPredecessor } from './investment-predecessor'

const hash = /^[0-9a-f]{64}$/
const envelope = lazyZodSchema(() =>
  z.strictObject({
    version: z.literal([1, 2]),
    owner: z.string().regex(hash),
    generation: z.int().positive(),
    preference: z.union([preference, z.literal('auto')]).nullable(),
    receipts: z.array(receipt).max(1024)
  })
)

function decode(bytes: Buffer) {
  const state = envelope.parse(JSON.parse(bytes.subarray(64).toString()))
  const json = JSON.stringify(state)
  const { receipts } = state
  checkFormat(
    bytes.equals(Buffer.from(key('processing.settings', json) + json)) &&
      (state.version === 1
        ? receipts.every((row) => !row.subject && !row.closed)
        : receipts.length <= 1) &&
      receipts.every((row) => (row.status === 'completed') === !!row.proposal)
  )
  return state
}

function project(db: Database, scope: string, bytes: Buffer) {
  checkFormat(hash.test(scope))
  const value = bytes.toString()
  if (value.startsWith('{"schema":1,"destination":')) {
    return
  }
  if (bytes.length <= 64) {
    const kind = z.uuidv4().safeParse(value).success ? 'request' : 'run'
    checkFormat(kind === 'request' || (status.safeParse(value).success && value !== 'completed'))
    db.prepare('INSERT INTO processing_keys VALUES(?,?,?)').run(scope, kind, value)
    return
  }
  const { owner, generation, preference: model, receipts, version } = decode(bytes)
  if (scope === owner) {
    writeSettings(db, {
      owner,
      generation,
      mode: model === 'auto' ? 'unset' : model ? 'model' : 'chat',
      preference:
        model && model !== 'auto' ? { ...model, route: stripRouteCatalog(model.route) } : null,
      backgroundGrant: false,
      latest: receipts.at(-1)?.runId ?? null
    })
  } else {
    const [row] = receipts
    checkFormat(
      version === 2 &&
        model === null &&
        row &&
        scope === key('processing.run.index', owner, row.runId) &&
        (row.status === 'completed' || (row.status === 'unknown' && !row.closed))
    )
    const requestKey = key('processing.request.index', owner, row.requestId)
    const request = db
      .prepare("SELECT body FROM records WHERE family='journal' AND scope=?")
      .get(requestKey)
    checkFormat(
      request?.body instanceof Uint8Array &&
        Buffer.from(request.body).equals(Buffer.from(row.runId))
    )
  }
  for (const row of receipts) {
    writeReceipt(db, owner, row)
  }
}

export function convertProcessing(db: Database, journals: { owner: string; path: string }[]) {
  for (const { owner, path } of journals) {
    const bytes = readPredecessor(path)
    if (bytes.toString().startsWith('{"schema":1,"destination":')) {
      continue
    }
    const prior = db
      .prepare("SELECT body FROM records WHERE family='journal' AND scope=?")
      .get(owner)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (prior) {
      const proof = db
        .prepare("SELECT digest FROM imports WHERE family='journal' AND scope=?")
        .get(owner)
      checkFormat(
        proof?.digest === digest ||
          (prior.body instanceof Uint8Array && Buffer.from(prior.body).equals(bytes))
      )
    } else {
      checkFormat(decode(bytes).owner === owner)
      project(db, owner, bytes)
      db.prepare("INSERT INTO imports VALUES ('journal',?,?)").run(owner, digest)
    }
  }
  // Retain the original envelopes and cursor history as read-only evidence.
  for (const { scope, body } of db
    .prepare("SELECT scope,body FROM records WHERE family='journal'")
    .iterate()) {
    checkFormat(typeof scope === 'string' && body instanceof Uint8Array)
    project(db, scope, Buffer.from(body))
  }
}
