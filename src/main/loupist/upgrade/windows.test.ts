import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultLocalOrcaProfile } from '../../../shared/orca-profiles/orca-profiles'
import {
  resetWindowsSecurityLoadForTests,
  setWindowsSecurityForTests
} from '../../../shared/secure-storage/windows-security-addon'
import {
  createFakeWindowsSecurity,
  FAKE_USER_SID
} from '../../../shared/secure-storage/windows-security-addon.test-fixture'
import {
  findPrivateDaclViolation,
  findSecureDaclViolation
} from '../../../shared/secure-storage/windows-secure-dacl'
import { hardenWindowsCredentialPath } from '../../../shared/secure-storage/windows-credential-file-io'
import { workerDirectory } from '../worker-directory.test-fixture'
import { maintainRoot } from './session'
import { objectPath, temporaryPath } from './snapshot'
import { protectDatabaseParents, workingTree } from './work'

const locked = vi.hoisted(() => new Set<string>())
const copied = vi.hoisted((): string[] => [])
vi.mock(import('node:fs'), async (load) => {
  const fs = await load()
  function check(path: unknown) {
    if (typeof path === 'string' && locked.delete(path)) {
      throw Object.assign(new Error('Sharing violation'), { code: 'EBUSY' })
    }
  }
  return {
    ...fs,
    copyFileSync(from, to, mode) {
      if (typeof to === 'string') {
        copied.push(to)
      }
      fs.copyFileSync(from, to, mode)
    },
    renameSync(from, to) {
      check(from)
      fs.renameSync(from, to)
    },
    rmSync(path, options) {
      check(path)
      fs.rmSync(path, options)
    }
  }
})

const uuid = '12345678-1234-4234-8234-123456789abc'
const scope = 'b'.repeat(64)
const world = `world-${'d'.repeat(64)}`

it('keeps Store and installer staging, sidecars and backups below MAX_PATH', () => {
  const appData = String.raw`C:\Users\username\AppData`
  for (const root of [
    win32.join(appData, 'Roaming', 'loupist-desktop'),
    win32.join(
      appData,
      'Local',
      'Packages',
      'JunhoYoon.Loupist_abcdefghijklm',
      'LocalCache',
      'Roaming',
      'loupist-desktop'
    )
  ]) {
    const control = win32.join(root, '.loupist-upgrades')
    const profiles = ['local-default', `local-${uuid}`].map((id) => ({
      id,
      createdAt: 1,
      stores: {},
      lens: [scope],
      legacy: []
    }))
    const work = workingTree(join(control, 'w123456'), profiles)
    for (const { id } of profiles) {
      for (const file of [
        'profile-state.db',
        'loupist.sqlite',
        'loupist/knowledge-v1.sqlite',
        `loupist/${world}/changes.sqlite`,
        `loupist/lens/${scope}/.local/index.sqlite`,
        `loupist/lens/${scope}/meta/revisions/${'a'.repeat(64)}.jsonl`
      ]) {
        const key = `profiles/${id}/${file}`
        const suffix = file.endsWith('.jsonl') ? '' : '-journal'
        const backup = objectPath(join(control, 'backups', uuid, 'objects'), key)
        const stage = objectPath(join(control, 'sessions', uuid, 'stage'), key)
        for (const path of [backup, temporaryPath(dirname(backup)), stage, work.path(key)]) {
          expect(win32.normalize(path + suffix).length).toBeLessThan(250)
        }
      }
    }
  }
})

it('protects staged database parents and survives transient Windows rename and removal failures', async () => {
  const root = workerDirectory('upgrade-win-')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const security = createFakeWindowsSecurity()
  const profile = createDefaultLocalOrcaProfile(1)
  const dir = join(root, 'profiles', profile.id)
  const old = join(dir, 'aie', world, 'archive')
  mkdirSync(join(dir, 'aie', world), { recursive: true })
  writeFileSync(old, 'retained')
  writeFileSync(
    join(root, 'orca-profile-index.json'),
    JSON.stringify({
      schemaVersion: 1,
      activeProfileId: profile.id,
      profiles: [profile]
    })
  )
  try {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    setWindowsSecurityForTests(security)
    locked.add(old)
    let staged = ''
    await maintainRoot(root, {
      progress(phase) {
        if (phase === 'sealed') {
          const control = join(root, '.loupist-upgrades')
          const { id } = JSON.parse(readFileSync(join(control, 'active.json'), 'utf8'))
          staged = join(control, `w${id.slice(0, 6)}`, 'p', '0')
          locked.add(join(staged, 'aie'))
        }
      }
    })
    for (const parent of [staged, join(staged, 'loupist'), join(staged, 'loupist', world)]) {
      expect(findSecureDaclViolation(security.getDaclAces(parent), FAKE_USER_SID, true)).toBeNull()
    }
    expect(locked.size).toBe(0)
    expect(existsSync(old)).toBe(false)
    expect(readFileSync(join(dir, 'loupist', world, 'archive'), 'utf8')).toBe('retained')
  } finally {
    locked.clear()
    copied.length = 0
    resetWindowsSecurityLoadForTests()
    Object.defineProperty(process, 'platform', platform)
    rmSync(root, { recursive: true, force: true })
  }
})

it('hardens scratch and stage before cloning, secures staged SQLite files, and invalidates directory cache on recreate', async () => {
  const root = workerDirectory('upgrade-win-dacl-')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const security = createFakeWindowsSecurity()
  const profile = createDefaultLocalOrcaProfile(1)
  const dir = join(root, 'profiles', profile.id)
  mkdirSync(join(dir, 'aie', world), { recursive: true })
  writeFileSync(join(dir, 'aie', world, 'archive'), 'retained')
  writeFileSync(
    join(root, 'orca-profile-index.json'),
    JSON.stringify({
      schemaVersion: 1,
      activeProfileId: profile.id,
      profiles: [profile]
    })
  )
  try {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    setWindowsSecurityForTests(security)
    copied.length = 0
    const hardenedBeforeClone = new Map<string, boolean>()
    const originalCopy = security.setDaclSddl.bind(security)
    let sessionId = ''
    let scratch = ''
    let stage = ''
    await maintainRoot(root, {
      progress(phase) {
        if (phase === 'sealed') {
          const control = join(root, '.loupist-upgrades')
          sessionId = JSON.parse(readFileSync(join(control, 'active.json'), 'utf8')).id
          scratch = join(control, `w${sessionId.slice(0, 6)}`)
          stage = join(control, 'sessions', sessionId, 'stage')
          security.setDaclSddl = (addonPath, sddl) => {
            originalCopy(addonPath, sddl)
            for (const target of [scratch, stage]) {
              if (addonPath.endsWith(target)) {
                hardenedBeforeClone.set(
                  target,
                  copied.every((dest) => !dest.startsWith(scratch))
                )
              }
            }
          }
        }
      }
    })
    security.setDaclSddl = originalCopy
    expect(hardenedBeforeClone.get(scratch)).toBe(true)
    expect(hardenedBeforeClone.get(stage)).toBe(true)
    expect(findSecureDaclViolation(security.getDaclAces(scratch), FAKE_USER_SID, true)).toBeNull()
    expect(findSecureDaclViolation(security.getDaclAces(stage), FAKE_USER_SID, true)).toBeNull()

    const stagedDir = join(root, 'staged-profile')
    const stagedWorld = join(stagedDir, 'loupist', world)
    mkdirSync(stagedWorld, { recursive: true })
    const files = [
      join(stagedDir, 'loupist.sqlite'),
      join(stagedDir, 'loupist.sqlite-wal'),
      join(stagedDir, 'loupist', 'knowledge-v1.sqlite'),
      join(stagedWorld, 'changes.sqlite')
    ]
    for (const file of files) {
      writeFileSync(file, 'db')
    }
    await protectDatabaseParents(stagedDir)
    for (const parent of [stagedDir, join(stagedDir, 'loupist'), stagedWorld]) {
      expect(findSecureDaclViolation(security.getDaclAces(parent), FAKE_USER_SID, true)).toBeNull()
    }
    for (const file of files) {
      expect(findPrivateDaclViolation(security.getDaclAces(file), FAKE_USER_SID)).toBeNull()
    }

    const setsBefore = security.callsFor('set', stagedDir).length
    expect(setsBefore).toBe(1)
    expect(await hardenWindowsCredentialPath(stagedDir, true)).toBe(true)
    expect(security.callsFor('set', stagedDir).length).toBe(1)
    rmSync(stagedDir, { recursive: true, force: true })
    mkdirSync(stagedDir, { recursive: true })
    security.dacls.delete(stagedDir)
    expect(await hardenWindowsCredentialPath(stagedDir, true)).toBe(true)
    expect(security.callsFor('set', stagedDir).length).toBe(2)
    expect(findSecureDaclViolation(security.getDaclAces(stagedDir), FAKE_USER_SID, true)).toBeNull()
  } finally {
    locked.clear()
    copied.length = 0
    resetWindowsSecurityLoadForTests()
    Object.defineProperty(process, 'platform', platform)
    rmSync(root, { recursive: true, force: true })
  }
})
