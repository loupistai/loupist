import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { createDefaultLocalOrcaProfile } from '../../../shared/orca-profiles/orca-profiles'
import { databaseVersion, requireCurrentRoot } from '../../../shared/loupist/upgrade/inventory'
import { openWritableProfileStateDatabase } from '../../persistence/profile-state/database/profile-state-database'
import {
  importProfileStateJson,
  readProfileStateParsedSnapshot
} from '../../persistence/profile-state/documents/profile-state-documents'
import Database from '../../sqlite/sync-database'
import { maintainRoot } from './session'
import { isCurrentRoot } from './current-root'
import { compose, digest } from './plan'
import { objectPath } from './snapshot'

const roots: string[] = []
function fresh() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'upgrade-')))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function fixture() {
  const root = fresh()
  const profile = createDefaultLocalOrcaProfile(1)
  const dir = join(root, 'profiles', profile.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const index = join(root, 'orca-profile-index.json')
  const original = JSON.stringify({
    schemaVersion: 1,
    activeProfileId: profile.id,
    profiles: [profile]
  })
  writeFileSync(index, original)
  const path = join(dir, 'profile-state.db')
  const source = join(root, 'test.db')
  const { db } = openWritableProfileStateDatabase(source, profile.id)
  try {
    db.exec(
      "DELETE FROM profile_state_meta WHERE key='root_generation'; PRAGMA user_version=3; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)"
    )
    copyFileSync(source, path)
    importProfileStateJson(
      db,
      '{"settings":{"knowledgeEnabled":false},"automationRuns":[],"ui":{"sortBy":"recent"}}'
    )
    copyFileSync(`${source}-wal`, `${path}-wal`)
  } finally {
    db.close()
  }
  return { root, index, path, original, control: join(root, '.loupist-upgrades') }
}

it('restores a committed WAL-only choice and absent backup after failing publication', async () => {
  const { root, index, path, original, control } = fixture()
  let reached = false
  await expect(
    maintainRoot(root, {
      progress(phase, count, total) {
        if (phase === 'replaced' && count === total) {
          reached = true
          throw new Error('interrupted')
        }
      }
    })
  ).rejects.toMatchObject({ code: 'recovery_required' })
  expect(reached).toBe(true)
  expect(readFileSync(index, 'utf8')).toBe(original)
  expect(existsSync(`${index}.bak`)).toBe(false)
  expect(existsSync(join(control, 'active.json'))).toBe(false)
  const db = new Database(path, { readonly: true })
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(3)
    expect(readProfileStateParsedSnapshot(db).state).toEqual({
      settings: { knowledgeEnabled: false },
      automationRuns: [],
      ui: { sortBy: 'recent' }
    })
  } finally {
    db.close()
  }
})

it('keeps unfinished upgrades fenced, resumes the sealed set, and leaves a warm root alone', async () => {
  expect(await maintainRoot(fresh())).toEqual({ snapshots: 0, writes: 0, rebuilt: 0 })
  const { root, path, control, index } = fixture()
  const lock = join(root, 'loupist.lock')
  writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: 'held' }))
  const fast = () => isCurrentRoot(root, lock, 'held')
  await expect(
    maintainRoot(root, {
      progress(phase) {
        if (phase === 'sealed') {
          throw new Error('interrupted')
        }
      }
    })
  ).rejects.toMatchObject({ code: 'recovery_required' })
  expect(() => requireCurrentRoot(root)).toThrow(
    expect.objectContaining({ code: 'upgrade_in_progress' })
  )
  expect(await fast()).toBe(false)
  const backups = readdirSync(join(control, 'backups'))
  expect(backups).toHaveLength(1)
  expect((await maintainRoot(root)).snapshots).toBe(0)
  expect(readdirSync(join(control, 'backups'))).toEqual(backups)
  expect(await fast()).toBe(true)
  expect(await isCurrentRoot(root, lock, 'replaced')).toBe(false)
  const db = new Database(path, { readonly: true })
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(4)
    expect(readProfileStateParsedSnapshot(db).state).toEqual({
      settings: { knowledgeEnabled: false },
      automationRuns: [],
      ui: { sortBy: 'smart', _sortBySmartMigrated: true }
    })
  } finally {
    db.close()
  }
  expect(await maintainRoot(root)).toEqual({ snapshots: 0, writes: 0, rebuilt: 0 })
  writeFileSync(`${index}.bak`, '{"schemaVersion":3}')
  expect(await fast()).toBe(false)
  expect(() => requireCurrentRoot(root)).toThrow(expect.objectContaining({ code: 'newer_data' }))
})

it('compiles the full path before editing and combines repeated dirty groups once', () => {
  const steps = compose<string>(1, 4, [
    { from: 1, to: 2, apply: (text) => text.replace('A', 'B'), dirty: ['search'] },
    { from: 2, to: 3, apply: (text) => text.replace('B', 'C'), dirty: ['search'] },
    { from: 3, to: 4, apply: (text) => text.replace('C', 'D'), dirty: ['search'] }
  ])
  expect(steps.transform('A\r\n## My Notes\r\n개인 🐋  ')).toBe('D\r\n## My Notes\r\n개인 🐋  ')
  expect([...steps.dirty]).toEqual(['search'])
  expect(() => compose(1, 3, [{ from: 1, to: 2, apply: (v) => v }])).toThrow()
})

it('never interprets a missing staged database after interruption as an intended delete', async () => {
  const { root, path, control, index, original } = fixture()
  const bytes = readFileSync(path)
  await expect(
    maintainRoot(root, {
      progress(phase) {
        if (phase === 'converted') {
          throw new Error('interrupted')
        }
      }
    })
  ).rejects.toMatchObject({ code: 'recovery_required' })
  const { id } = JSON.parse(readFileSync(join(control, 'active.json'), 'utf8'))
  rmSync(
    objectPath(join(control, 'sessions', id, 'stage'), 'profiles/local-default/profile-state.db')
  )
  await expect(maintainRoot(root)).rejects.toMatchObject({ code: 'recovery_required' })
  expect(readFileSync(index, 'utf8')).toBe(original)
  expect(readFileSync(path).equals(bytes)).toBe(true)
  expect(existsSync(join(control, 'active.json'))).toBe(false)
  expect((await maintainRoot(root)).writes).toBeGreaterThan(0)
})

it('rolls back the published prefix while preserving an independent change to a later file', async () => {
  const { root, path, control, index, original } = fixture()
  const marker = `${path}.authority`
  await expect(
    maintainRoot(root, {
      progress(phase, count) {
        if (phase === 'replaced' && count === 1) {
          writeFileSync(marker, 'independent', { flag: 'wx' })
        }
      }
    })
  ).rejects.toMatchObject({ code: 'recovery_required' })
  expect(readFileSync(index, 'utf8')).toBe(original)
  expect(readFileSync(marker, 'utf8')).toBe('independent')
  expect(existsSync(`${index}.bak`)).toBe(false)
  expect(existsSync(join(control, 'active.json'))).toBe(false)
})

it('recovers a truncated index from its sibling without losing the private predecessor tree', async () => {
  const { root, index, control, original } = fixture()
  writeFileSync(`${index}.bak`, original)
  writeFileSync(index, '{')
  const dir = join(root, 'profiles', 'local-default')
  const old = join(dir, 'aie', 'unrecognized')
  mkdirSync(old, { mode: 0o700, recursive: true })
  const bytes = Buffer.from('opaque\0source\r\n')
  writeFileSync(join(old, 'archive'), bytes)
  await maintainRoot(root)
  const { session } = JSON.parse(readFileSync(join(control, 'current.json'), 'utf8'))
  expect(
    readFileSync(
      objectPath(join(control, 'backups', session, 'objects'), 'orca-profile-index.json'),
      'utf8'
    )
  ).toBe('{')
  expect(readFileSync(join(dir, 'loupist', 'unrecognized', 'archive')).equals(bytes)).toBe(true)
  expect(await maintainRoot(root)).toEqual({ snapshots: 0, writes: 0, rebuilt: 0 })
})

it('copies root-local keybindings once and respects a later deletion', async () => {
  const { root } = fixture()
  mkdirSync(join(root, '.orca'), { mode: 0o700 })
  const original = join(root, '.orca', 'keybindings.json')
  const current = join(root, '.loupist', 'keybindings.json')
  const bindings = '\ufeff{\r\n  "version": 1, "platforms": {}\r\n}\r\n'
  writeFileSync(original, bindings, { mode: 0o600 })
  await maintainRoot(root)
  expect(readFileSync(current, 'utf8')).toBe(bindings)
  rmSync(current)
  expect(await maintainRoot(root)).toEqual({ snapshots: 0, writes: 0, rebuilt: 0 })
  expect(existsSync(current)).toBe(false)
  expect(readFileSync(original, 'utf8')).toBe(bindings)
})

it('publishes only the validated Lens v1 suggestion deletion after an interrupted dismissal', async () => {
  const { root } = fixture()
  const lens = join(root, 'profiles', 'local-default', 'loupist', 'lens')
  const scope = join(lens, 'a'.repeat(64))
  const other = join(lens, 'b'.repeat(64))
  const name = `meta/suggestions/${'c'.repeat(64)}.json`
  for (const folder of [scope, other]) {
    mkdirSync(join(folder, 'meta/suggestions'), { recursive: true })
    writeFileSync(join(folder, name), 'pending')
  }
  writeFileSync(
    join(other, 'manifest.json'),
    JSON.stringify({ format: 'loupist.lens.v2', generation: 1, minReader: 2 })
  )
  writeFileSync(
    join(scope, 'manifest.json'),
    JSON.stringify({
      format: 'loupist.lens.v1',
      receipts: [],
      enabled: false,
      revision: 1,
      ruleHash: digest(''),
      hasContent: false
    })
  )
  const tx = join(scope, '.transaction.json')
  writeFileSync(tx, JSON.stringify([{ path: name, before: digest('pending'), after: null }]))
  await maintainRoot(root)
  expect(existsSync(tx)).toBe(false)
  expect(existsSync(join(scope, name))).toBe(false)
  expect(readFileSync(join(other, name), 'utf8')).toBe('pending')
  expect(JSON.parse(readFileSync(join(scope, 'manifest.json'), 'utf8')).format).toBe(
    'loupist.lens.v2'
  )
  expect(existsSync(join(scope, '.local/index.sqlite'))).toBe(true)
  expect(() => requireCurrentRoot(root)).not.toThrow()
})

it('recovers a hot rollback journal only in staging and restores the exact family on failure', async () => {
  const { root, path } = fixture()
  const journal = `${path}-journal`
  const writer = new Database(path)
  const mainCopy = join(root, 'main')
  const sideCopy = join(root, 'journal')
  try {
    writer.exec(`PRAGMA journal_mode=DELETE; PRAGMA cache_size=1; BEGIN EXCLUSIVE;
      PRAGMA user_version=92; DELETE FROM profile_state_documents;
      CREATE TABLE spill(x BLOB); INSERT INTO spill VALUES(zeroblob(100000))`)
    copyFileSync(path, mainCopy)
    copyFileSync(journal, sideCopy)
  } finally {
    writer.close()
  }
  copyFileSync(mainCopy, path)
  copyFileSync(sideCopy, journal)
  const raw = readFileSync(path)
  const side = readFileSync(journal)
  expect(side.subarray(0, 8).toString('hex')).toBe('d9d505f920a163d7')
  expect(() => requireCurrentRoot(root)).toThrow(
    expect.objectContaining({ code: 'upgrade_required' })
  )
  let replaced = false
  await expect(
    maintainRoot(root, {
      progress(phase, count, total) {
        if (phase === 'replaced' && count === total) {
          replaced = true
          throw new Error('interrupted')
        }
      }
    })
  ).rejects.toMatchObject({ code: 'recovery_required' })
  expect(replaced).toBe(true)
  expect(readFileSync(path).equals(raw)).toBe(true)
  expect(readFileSync(journal).equals(side)).toBe(true)
  await maintainRoot(root)
  expect(existsSync(journal)).toBe(false)
  const db = new Database(path, { readonly: true })
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(4)
    expect(readProfileStateParsedSnapshot(db).state.settings).toEqual({ knowledgeEnabled: false })
  } finally {
    db.close()
  }
})

it('reads a committed WAL version after a desktop writer releases an exclusive lock', async () => {
  const path = join(fresh(), 'writer.db')
  const writer = new Worker(
    `
    const { parentPort,workerData } = require('node:worker_threads')
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(workerData)
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA user_version=3')
    parentPort.postMessage('locked')
    parentPort.once('message', () => setTimeout(() => db.close(), 50))
  `,
    { eval: true, workerData: path }
  )
  try {
    await once(writer, 'message')
    writer.postMessage('release')
    expect(databaseVersion(path, 'core')).toBe(3)
  } finally {
    await writer.terminate()
  }
})
