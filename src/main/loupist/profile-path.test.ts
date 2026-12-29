import { win32 } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  resetWindowsSecurityLoadForTests,
  setWindowsSecurityForTests
} from '../../shared/secure-storage/windows-security-addon'
import {
  createFakeWindowsSecurity,
  FAKE_USER_SID
} from '../../shared/secure-storage/windows-security-addon.test-fixture'
import { profilePathMatches, profileWorkerData, requireProfilePath } from './profile-path'

const host = vi.hoisted(() => ({
  main: true,
  workerData: { windowsStore: false },
  realpath: vi.fn<(path: string) => string>(),
  split: '',
  link: '',
  reparse: '',
  otherDevice: false
}))
vi.mock('node:worker_threads', () => ({
  get isMainThread() {
    return host.main
  },
  workerData: host.workerData
}))
vi.mock('node:fs/promises', async (load) => {
  const inspect = (path: string) => ({
    ino: path === host.split && !host.otherDevice ? 9007199254740993n : 9007199254740992n,
    dev: path === host.split && host.otherDevice ? 7n : 5n,
    isSymbolicLink: () => path === host.link
  })
  return {
    ...(await load<object>()),
    realpath: host.realpath,
    stat: inspect,
    lstat: inspect
  }
})

const roots = {
  family: 'JunhoYoon.Loupist_abcdefghijklm',
  roaming: 'C:\\Users\\test\\AppData\\Roaming',
  local: 'C:\\Users\\test\\AppData\\Local'
}
const projected =
  'C:\\Users\\test\\AppData\\Local\\Packages\\JunhoYoon.Loupist_abcdefghijklm\\LocalCache\\Roaming'
const profile = win32.join(roots.roaming, 'loupist-desktop', 'profiles', 'local-default')
const map = (path: string) => path.replace(roots.roaming, projected)
const held = new Set<string>()

function desktop(store: boolean) {
  vi.stubGlobal(
    'process',
    Object.create(process, { platform: { value: 'win32' }, windowsStore: { value: store } })
  )
}

beforeEach(() => {
  desktop(true)
  host.main = true
  host.split = host.link = host.reparse = ''
  host.otherDevice = false
  host.realpath.mockImplementation(map)
  setWindowsSecurityForTests({
    ...createFakeWindowsSecurity(),
    currentPackageAppData: () => roots,
    pinPath(path) {
      const name = path.replace(/^\\\\\?\\/, '')
      if (name === host.reparse) {
        throw new Error('reparse point')
      }
      held.add(name)
      return {
        ino: 9007199254740992n,
        owner: FAKE_USER_SID,
        dacl: null,
        close: () => held.delete(name)
      }
    }
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  resetWindowsSecurityLoadForTests()
  expect(held.size).toBe(0)
})

it('accepts the same Store profile and Knowledge objects across the main and storage worker gates', async () => {
  expect(await profilePathMatches(profile, 'desktop-knowledge')).toBe(true)
  Object.assign(host.workerData, profileWorkerData(profile))
  host.main = false
  desktop(false)
  expect(await profilePathMatches(profile, 'profile-database')).toBe(true)
  const folder = win32.join(profile, 'loupist')
  expect(await profilePathMatches(folder, 'knowledge-provision')).toBe(true)
  expect(
    await profilePathMatches(win32.join(folder, 'knowledge-v1.sqlite'), 'knowledge-worker')
  ).toBe(true)
  host.workerData.windowsStore = false
  expect(await profilePathMatches(profile, 'profile-database')).toBe(false)
})

it('does not accept an alias outside the current Store package and exact profile suffix', async () => {
  desktop(false)
  expect(await profilePathMatches(profile, 'desktop-knowledge')).toBe(false)
  desktop(true)
  for (const actual of [
    map(profile).replace('abcdefghijklm', 'bbbbbbbbbbbbb'),
    `${map(profile)}-other`,
    profile
  ]) {
    host.realpath.mockReturnValueOnce(actual)
    expect(await profilePathMatches(profile, 'desktop-knowledge')).toBe(false)
  }
  expect(
    await profilePathMatches(profile.replace('loupist-desktop', 'other'), 'profile-database')
  ).toBe(false)
  setWindowsSecurityForTests(createFakeWindowsSecurity())
  expect(await profilePathMatches(profile, 'profile-database')).toBe(false)
})

it('rejects split directories, symlinks and reparse points on either chain and releases pins', async () => {
  const folder = win32.join(profile, 'loupist')
  host.split = map(profile)
  expect(await profilePathMatches(folder, 'knowledge-provision')).toBe(false)
  host.otherDevice = true
  expect(await profilePathMatches(folder, 'knowledge-provision')).toBe(false)
  host.split = ''
  host.link = folder
  expect(await profilePathMatches(folder, 'knowledge-provision')).toBe(false)
  host.link = ''
  for (const name of [roots.roaming, win32.dirname(projected), map(folder)]) {
    host.reparse = name
    expect(await profilePathMatches(folder, 'knowledge-provision')).toBe(false)
  }
})

it('distinguishes an unavailable package helper from an unverified profile projection', async () => {
  host.realpath.mockImplementation((path) => path)
  await expect(requireProfilePath(profile, 'profile-database')).rejects.toMatchObject({
    details: { reason: 'storage_unavailable', stage: 'profile_path' }
  })
  setWindowsSecurityForTests(null, 'private exception from a synthetic profile')
  await expect(requireProfilePath(profile, 'profile-database')).rejects.toMatchObject({
    details: { reason: 'storage_unavailable', stage: 'windows_security_addon' }
  })
})
