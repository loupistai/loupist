import { isPlainRecord } from '../../../../shared/validation/plain-record'
import { strictLocalProfile } from '../../../startup/desktop-runtime-policy'
import { profileStateTableNames } from './profile-state-database-validation'
import { profileStateMetaSql, assertProfileStateMetaFormat } from './profile-state-format'
import type Database from '../../../sqlite/sync-database'
import {
  PROFILE_STATE_META_REVISION,
  PROFILE_STATE_DOCUMENT_PARTS_TABLE,
  PROFILE_STATE_DOCUMENT_PARTS_META_TABLE
} from './profile-state-database-schema'
import {
  PROFILE_STATE_AUTOMATION_RUNS_META_TABLE,
  PROFILE_STATE_AUTOMATION_RUNS_TABLE
} from '../automation-runs/profile-state-automation-runs-model'
import { ProfileStateDocumentCorruptionError } from '../documents/profile-state-document-validation'

export function readProfileStateRevision(db: Database.Database, checkRepair = false): number {
  const tables = strictLocalProfile() || checkRepair ? profileStateTableNames(db) : undefined
  const row = db.prepare(profileStateMetaSql(tables)).get(PROFILE_STATE_META_REVISION)
  assertProfileStateMetaFormat(row)
  if (!isPlainRecord(row) || typeof row.value !== 'string') {
    return 0
  }
  const revision = Number(row.value)
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new ProfileStateDocumentCorruptionError('Profile state revision is invalid')
  }
  if (!checkRepair || revision === 0) {
    return revision
  }

  // Recovery admission must see every valid counter before any payload failure can hide one.
  const ahead = db
    .prepare(
      `SELECT 1 FROM (
        SELECT revision FROM profile_state_documents
        UNION ALL SELECT revision FROM ${PROFILE_STATE_AUTOMATION_RUNS_TABLE}
        UNION ALL SELECT revision FROM ${PROFILE_STATE_AUTOMATION_RUNS_META_TABLE}${
          tables?.has(PROFILE_STATE_DOCUMENT_PARTS_TABLE) &&
          tables.has(PROFILE_STATE_DOCUMENT_PARTS_META_TABLE)
            ? `
        UNION ALL SELECT revision FROM ${PROFILE_STATE_DOCUMENT_PARTS_META_TABLE}`
            : ''
        }
      ) WHERE typeof(revision) IN ('integer', 'real')
        AND revision BETWEEN 1 AND ? AND revision = CAST(revision AS INTEGER)
        AND revision > ? LIMIT 1`
    )
    .get(Number.MAX_SAFE_INTEGER, revision)
  if (ahead !== undefined) {
    throw new ProfileStateDocumentCorruptionError('Profile state rows exceed the profile revision')
  }
  return revision
}

/** Unchanged domains may lag the profile revision, but cannot lead it. */
export function assertProfileStateDocumentRevision(
  revision: number,
  profileRevision: number,
  domain: string
): void {
  if (revision > profileRevision) {
    throw new ProfileStateDocumentCorruptionError(
      `Profile state document revision ${revision} exceeds profile revision ${profileRevision}`,
      domain
    )
  }
}
