import { lstatSync } from 'node:fs'
import Database from '../../sqlite/sync-database'
import { pinKnowledgeFile } from '../knowledge-files'
import { checkFormat, verifyCatalog } from '../sqlite-format'

const maxBytes = 512 * 1024
const schema = {
  journal:
    'CREATE TABLE journal(singleton INTEGER PRIMARY KEY CHECK(singleton=1), body BLOB NOT NULL) STRICT'
}

export function readPredecessor(path: string): Buffer {
  const lease = pinKnowledgeFile(path)
  try {
    checkFormat(lstatSync(path).size <= 4 * maxBytes)
    const db = new Database(path, { readonly: true, fileMustExist: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; BEGIN')
      checkFormat(
        db.pragma('application_id', { simple: true }) === 0x574c4431 &&
          db.pragma('user_version', { simple: true }) === 1
      )
      verifyCatalog(db, schema, false)
      const row = db
        .prepare('SELECT body FROM journal WHERE singleton=1 AND length(body)<=?')
        .get(maxBytes)
      checkFormat(row?.body instanceof Uint8Array)
      lease.check()
      return Buffer.from(row.body)
    } finally {
      db.close()
    }
  } finally {
    lease.close()
  }
}
