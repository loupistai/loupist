import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createDefaultLocalOrcaProfile } from '../../../shared/orca-profiles/orca-profiles'
import {
  ownProfileIndexInThisProcess,
  readProfileIndex,
  releaseProfileIndexInThisProcess,
  writeProfileIndex
} from '../../orca-profiles/profile-index-store'
import {
  openProfileStateDatabaseReadOnly,
  openWritableProfileStateDatabase
} from './database/profile-state-database'
import { acquireProfileStateMaintenance } from './access/profile-state-access'
import { restoreProfileStateJsonExport } from './legacy-json/profile-state-recovery'
import { restoreProfileStateDatabaseBackup } from './recovery/profile-state-database-recovery'
import { importProfileStateJson } from './documents/profile-state-documents'
import { getActiveProfileStateLocation } from './offline-access/profile-state-active-location'

vi.mock(import('../../startup/mac-local-build'), async (importOriginal) => ({
  ...(await importOriginal()),
  isolatedDesktop: true
}))

let root: string
afterEach(() => {
  releaseProfileIndexInThisProcess()
  rmSync(root, { recursive: true, force: true })
})

it('refuses a newer index before fallback or a cached write can replace either copy', () => {
  root = mkdtempSync(join(tmpdir(), 'local-index-'))
  const path = join(root, 'orca-profile-index.json')
  const profile = createDefaultLocalOrcaProfile(1)
  const index = {
    schemaVersion: 2,
    generation: 1,
    activeProfileId: profile.id,
    profiles: [profile]
  }
  const original = JSON.stringify(index)
  const future = JSON.stringify({ ...index, schemaVersion: 99 })
  writeFileSync(path, original)
  writeFileSync(`${path}.bak`, original)
  ownProfileIndexInThisProcess(root)
  expect(readProfileIndex(path)).toEqual(index)
  writeFileSync(path, future)
  expect(() => writeProfileIndex(path, index)).toThrow(
    expect.objectContaining({ code: 'newer-schema' })
  )
  releaseProfileIndexInThisProcess()
  expect(() => readProfileIndex(path)).toThrow(expect.objectContaining({ code: 'newer-schema' }))
  expect(() => getActiveProfileStateLocation(root)).toThrow(
    expect.objectContaining({ code: 'newer-schema' })
  )
  expect(readFileSync(path, 'utf8')).toBe(future)
  expect(readFileSync(`${path}.bak`, 'utf8')).toBe(original)
})

it('checks domain formats again inside a live transaction even when the revision did not change', () => {
  root = mkdtempSync(join(tmpdir(), 'local-domain-'))
  const path = join(root, 'profile-state.db')
  const { db } = openWritableProfileStateDatabase(path, 'local-default')
  try {
    importProfileStateJson(db, '{"settings":{"theme":"dark"}}')
    const other = openWritableProfileStateDatabase(path, 'local-default')
    try {
      other.db.exec(
        "UPDATE profile_state_documents SET domain_version = 99 WHERE domain = 'settings'"
      )
    } finally {
      other.db.close()
    }
    expect(() => importProfileStateJson(db, '{}', { expectedRevision: 1 })).toThrow(
      expect.objectContaining({ code: 'newer-schema' })
    )
    expect(
      db.prepare('SELECT domain_version, payload, revision FROM profile_state_documents').all()
    ).toEqual([{ domain_version: 99, payload: '{"theme":"dark"}', revision: 1 }])
  } finally {
    db.close()
  }
  const before = readFileSync(path)
  expect(() => openProfileStateDatabaseReadOnly(path, 'local-default')).toThrow(
    expect.objectContaining({ code: 'newer-schema' })
  )
  const actual = readFileSync(path)
  expect(actual.length).toBe(before.length)
  expect(actual.equals(before)).toBe(true)
})

const restoreCases = [
  'damaged documents',
  'uppercase metadata',
  'future before damage',
  'future after damage',
  'incomplete scan'
]

it.each(restoreCases)(
  'keeps the original profile in place on both maintenance restore paths with %s',
  (scenario) => {
    root = mkdtempSync(join(tmpdir(), 'local-restore-'))
    const profileId = 'local-default'
    const directory = join(root, 'profiles', profileId)
    const databasePath = join(directory, 'profile-state.db')
    const dataFile = join(directory, 'orca-data.json')
    const exportPath = join(directory, 'saved.json')
    const backupPath = `${databasePath}.backup.1234567890-00000000-1111-4111-8111-222222222222.db`
    const { db } = openWritableProfileStateDatabase(databasePath, profileId)
    const pageSize = Number(db.pragma('page_size', { simple: true }))
    const json = JSON.stringify({
      settings: { theme: 'dark' },
      ...Object.fromEntries(
        Array.from({ length: 28 }, (_, i) => [`extra${i}`, 'x'.repeat(pageSize / 8)])
      )
    })
    let pageOffset = 0
    try {
      importProfileStateJson(db, json)
      db.pragma('journal_mode = DELETE')
      copyFileSync(databasePath, backupPath)
      writeFileSync(exportPath, json)
      if (scenario === 'damaged documents' || scenario === 'uppercase metadata') {
        db.exec('UPDATE profile_state_automation_runs_meta SET domain_version = 99')
      } else if (scenario !== 'incomplete scan') {
        const edge = scenario === 'future before damage' ? 'MIN' : 'MAX'
        db.exec(`UPDATE profile_state_documents SET domain_version = 99
          WHERE rowid = (SELECT ${edge}(rowid) FROM profile_state_documents)`)
      }
      if (scenario === 'uppercase metadata') {
        db.exec(`ALTER TABLE profile_state_automation_runs_meta RENAME TO temp_meta;
          ALTER TABLE temp_meta RENAME TO PROFILE_STATE_AUTOMATION_RUNS_META`)
      } else {
        const page = db
          .prepare("SELECT rootpage FROM sqlite_master WHERE name = 'profile_state_documents'")
          .get()
        pageOffset = (Number(page?.rootpage) - 1) * pageSize
        expect(pageOffset).toBeGreaterThan(0)
      }
    } finally {
      db.close()
    }
    const before = readFileSync(databasePath)
    if (pageOffset) {
      if (scenario !== 'damaged documents') {
        // Damage the opposite leaf from the future tag. Interior pages store the rightmost pointer at +8.
        expect(before[pageOffset]).toBe(5)
        const offset = scenario === 'future after damage' ? before.readUInt16BE(pageOffset + 12) : 8
        pageOffset = (before.readUInt32BE(pageOffset + offset) - 1) * pageSize
        expect(before[pageOffset]).toBe(13)
      }
      before[pageOffset] = 0
      writeFileSync(databasePath, before)
    }
    const files = readdirSync(directory)
    const code = scenario === 'incomplete scan' ? 'unreadable' : 'newer-schema'
    const maintenance = acquireProfileStateMaintenance(root)
    try {
      const options = { maintenance, databasePath, profileId, dataFile, backupPath, exportPath }
      for (const restore of [restoreProfileStateDatabaseBackup, restoreProfileStateJsonExport]) {
        expect(() => restore(options)).toThrow(expect.objectContaining({ code }))
        expect(readdirSync(directory)).toEqual(files)
        const actual = readFileSync(databasePath)
        expect(actual.length).toBe(before.length)
        expect(actual.equals(before)).toBe(true)
        expect(existsSync(dataFile)).toBe(false)
      }
    } finally {
      maintenance.release()
    }
  }
)

it('leaves a prior verification slot intact and allocates no new copy on retry', () => {
  root = mkdtempSync(join(tmpdir(), 'local-slot-'))
  const profileId = 'local-default'
  const directory = join(root, 'profiles', profileId)
  const databasePath = join(directory, 'profile-state.db')
  const dataFile = join(directory, 'orca-data.json')
  const exportPath = join(directory, 'saved.json')
  const { db } = openWritableProfileStateDatabase(databasePath, profileId)
  db.close()
  writeFileSync(exportPath, '{}')
  const slot = `${databasePath}.verify-restore`
  mkdirSync(slot, { mode: 0o700 })
  const sentinel = join(slot, 'profile-state.db')
  writeFileSync(sentinel, 'keep')
  const before = readFileSync(databasePath)
  const entries = readdirSync(directory)
  const maintenance = acquireProfileStateMaintenance(root)
  try {
    const opts = { profileId, maintenance, databasePath, dataFile, exportPath }
    for (let i = 0; i < 2; i++) {
      expect(() => restoreProfileStateJsonExport(opts)).toThrow(
        expect.objectContaining({ code: 'unreadable' })
      )
      expect(readdirSync(directory)).toEqual(entries)
      expect(readFileSync(sentinel, 'utf8')).toBe('keep')
      const actual = readFileSync(databasePath)
      expect(actual.length).toBe(before.length)
      expect(actual.equals(before)).toBe(true)
    }
  } finally {
    maintenance.release()
  }
})

it.each([
  'DELETE FROM profile_state_automation_runs_meta',
  "UPDATE profile_state_automation_runs_meta SET domain = 'other'",
  "DELETE FROM profile_state_meta WHERE key = 'profile_id'",
  "DELETE FROM profile_state_meta WHERE key = 'revision'",
  "UPDATE profile_state_meta SET value = 'other' WHERE key = 'profile_id'",
  'DROP TABLE profile_state_meta'
])('preserves an ambiguous incumbent before either restore after %s', (sql) => {
  root = mkdtempSync(join(tmpdir(), 'local-target-'))
  const profileId = 'local-default'
  const directory = join(root, 'profiles', profileId)
  const databasePath = join(directory, 'profile-state.db')
  const dataFile = join(directory, 'orca-data.json')
  const exportPath = join(directory, 'saved.json')
  const backupPath = `${databasePath}.backup.1234567890-00000000-1111-4111-8111-222222222222.db`
  const { db } = openWritableProfileStateDatabase(databasePath, profileId)
  try {
    importProfileStateJson(db, '{"settings":{"theme":"dark"}}')
    db.pragma('journal_mode = DELETE')
    copyFileSync(databasePath, backupPath)
    writeFileSync(exportPath, '{}')
    db.exec(sql)
  } finally {
    db.close()
  }
  const before = readFileSync(databasePath)
  const entries = readdirSync(directory)
  const maintenance = acquireProfileStateMaintenance(root)
  try {
    const opts = { profileId, maintenance, databasePath, dataFile, exportPath, backupPath }
    for (const restore of [restoreProfileStateDatabaseBackup, restoreProfileStateJsonExport]) {
      expect(() => restore(opts)).toThrow(
        expect.objectContaining({
          code: sql.includes("value = 'other'") ? 'identity-mismatch' : 'unreadable'
        })
      )
      expect(readdirSync(directory)).toEqual(entries)
      const actual = readFileSync(databasePath)
      expect(actual.length).toBe(before.length)
      expect(actual.equals(before)).toBe(true)
    }
  } finally {
    maintenance.release()
  }
})
