import { isPlainRecord } from '../../../../shared/validation/plain-record'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { older, verify } from '../../../../shared/loupist/upgrade/compatibility'
import { entry } from '../../../../shared/loupist/upgrade/inventory'
import { convertDocument } from './document-steps'
import Database from '../../../sqlite/sync-database'
import { migrateProfileStateSchema } from '../database/profile-state-database'
import { PROFILE_STATE_DATABASE_SCHEMA_VERSION } from '../database/profile-state-database-schema'
import { assertSupportedProfileFormat } from '../database/profile-state-format-scan'
import { withProfileStateWriteTransaction } from '../database/profile-state-write-transaction'
import {
  verifyEmptyProfileStateSchema,
  verifyProfileStateSchema
} from '../database/profile-state-database-validation'
import { ensureProfileStateAuthorityMarker } from '../database/profile-state-authority-marker'
import {
  hashProfileStatePayload,
  parseProfileStateRoot
} from '../documents/profile-state-document-validation'
import {
  importProfileStateJson,
  profileStateJsonMatchesAcceptance,
  validateProfileStateSnapshot,
  exportProfileStateJson
} from '../documents/profile-state-documents'
import { profileStateJsonExportPath } from '../legacy-json/profile-state-export-path'
import { readProfileStateJsonAcceptance } from '../legacy-json/profile-state-json-acceptance'

function convert(domain: string, value: unknown) {
  if (!isPlainRecord(value)) {
    return
  }
  convertDocument(domain, value)
}

function upgradeDocuments(db: Database, now: number) {
  const revision = validateProfileStateSnapshot(db)
  const marker = readProfileStateJsonAcceptance(db)
  verify(!marker || (marker.pending?.acceptedRevision ?? marker.acceptedRevision) <= revision)
  let changed = false
  for (const { domain, payload } of db
    .prepare("SELECT domain,payload FROM profile_state_documents WHERE domain IN ('settings','ui')")
    .all()) {
    verify(typeof domain === 'string' && typeof payload === 'string')
    const value: unknown = JSON.parse(payload)
    const initial = JSON.stringify(value)
    convert(domain, value)
    const next = JSON.stringify(value)
    if (next === initial) {
      continue
    }
    changed = true
    db.prepare(
      'UPDATE profile_state_documents SET payload=?,content_hash=?,revision=?,updated_at=? WHERE domain=?'
    ).run(next, hashProfileStatePayload(next), revision + 1, now, domain)
  }
  if (changed) {
    verify(Number.isSafeInteger(revision + 1))
    db.prepare("UPDATE profile_state_meta SET value=? WHERE key='revision'").run(
      String(revision + 1)
    )
  }
}

export function upgradeCoreCopy(
  db: Database,
  id: string,
  version: number,
  now: number,
  deferDocuments = false
) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
  verify(db.pragma('application_id', { simple: true }) === 0)
  verify(db.pragma('user_version', { simple: true }) === version)
  older(version, PROFILE_STATE_DATABASE_SCHEMA_VERSION, 0)
  if (version === 0) {
    verifyEmptyProfileStateSchema(db)
  } else {
    assertSupportedProfileFormat(db, true)
    verifyProfileStateSchema(db, id, version)
  }
  migrateProfileStateSchema(
    db,
    version,
    id,
    deferDocuments ? undefined : () => upgradeDocuments(db, now)
  )
  validateProfileStateSnapshot(db)
}

export function finalizeDocuments(directory: string, id: string, now: number) {
  const db = new Database(join(directory, 'profile-state.db'), { fileMustExist: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    withProfileStateWriteTransaction(db, () => {
      verify(db.pragma('user_version', { simple: true }) === PROFILE_STATE_DATABASE_SCHEMA_VERSION)
      verifyProfileStateSchema(db, id)
      upgradeDocuments(db, now)
      validateProfileStateSnapshot(db)
    })
  } finally {
    db.close()
  }
}

export function upgradeCore(
  directory: string,
  id: string,
  version: number,
  now: number,
  importing: boolean,
  deferDocuments = false
) {
  const file = join(directory, 'profile-state.db')
  const db = new Database(file, { fileMustExist: !importing })
  try {
    upgradeCoreCopy(db, id, version, now, deferDocuments)
    // Retained JSON stays untouched so bootstrap can offer a choice when the two copies diverge.
    if (importing) {
      verify(version === 0)
      const jsonPath = join(directory, 'orca-data.json')
      verify(entry(jsonPath))
      const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        readFileSync(jsonPath)
      )
      const state = parseProfileStateRoot(json)
      if (!deferDocuments) {
        for (const domain of ['settings', 'ui']) {
          convert(domain, state[domain])
        }
      }
      const revision = importProfileStateJson(db, JSON.stringify(state), {
        acceptedLegacyJsonHash: hashProfileStatePayload(json),
        expectedRevision: 0,
        now: () => now
      })
      writeFileSync(profileStateJsonExportPath(jsonPath, revision), exportProfileStateJson(db), {
        flag: 'wx',
        mode: 0o600
      })
      verify(profileStateJsonMatchesAcceptance(db, json))
    }
    ensureProfileStateAuthorityMarker(file)
  } finally {
    db.close()
  }
}
