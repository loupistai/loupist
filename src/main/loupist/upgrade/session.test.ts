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
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { createDefaultLocalOrcaProfile } from '../../../shared/orca-profiles/orca-profiles'
import { requireCurrentRoot } from '../../../shared/loupist/upgrade/inventory'
import { openWritableProfileStateDatabase } from '../../persistence/profile-state/database/profile-state-database'
import {
  importProfileStateJson,
  readProfileStateParsedSnapshot
} from '../../persistence/profile-state/documents/profile-state-documents'
import Database from '../../sqlite/sync-database'
import { maintainRoot } from './session'
import { compose } from './plan'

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
  const backups = readdirSync(join(control, 'backups'))
  expect(backups).toHaveLength(1)
  expect((await maintainRoot(root)).snapshots).toBe(0)
  expect(readdirSync(join(control, 'backups'))).toEqual(backups)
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
  rmSync(join(control, 'sessions', id, 'stage', 'profiles', 'local-default', 'profile-state.db'))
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
    readFileSync(join(control, 'backups', session, 'objects', 'orca-profile-index.json'), 'utf8')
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
