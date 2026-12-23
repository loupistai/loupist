import { it, expect } from 'vitest'
import { pinWindowsDatabase } from './knowledge-files'
import { BUILTIN_ADMINISTRATORS_SID } from '../../shared/secure-storage/windows-secure-dacl'
import {
  createFakeWindowsSecurity,
  FAKE_USER_SID
} from '../../shared/secure-storage/windows-security-addon.test-fixture'

it('denies replaced sidecars and closes pinned ancestors on admission failure', () => {
  const file = String.raw`C:\profile\loupist\knowledge-v1.sqlite`
  const addon = createFakeWindowsSecurity()
  const security = { addon, userSid: FAKE_USER_SID }
  const active = new Set<string>()
  let replaced = ''
  addon.pinPath = (path, dir) => {
    if (path === replaced && dir) {
      throw new Error('reparse point')
    }
    if (path.startsWith(`${file}-`) && path !== replaced) {
      return null
    }
    active.add(path)
    const sid = path === replaced ? 'S-1-1-0' : FAKE_USER_SID
    return {
      owner: FAKE_USER_SID,
      ino: 1n,
      dacl: { protected: true, aces: [{ sid, type: 0, flags: 3, mask: 0x1f01ff }] },
      close() {
        active.delete(path)
      }
    }
  }
  const lease = pinWindowsDatabase(file, security)
  expect(active.has(file)).toBe(true)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    replaced = file + suffix
    expect(lease.check).toThrow('unavailable')
  }
  lease.close()
  replaced = String.raw`C:\profile\loupist`
  expect(() => pinWindowsDatabase(file, security)).toThrow('reparse point')
  expect(active.size).toBe(0)
})

it('admits administrator-owned private database paths while rejecting other owners and grants', () => {
  const file = String.raw`C:\profile\loupist.sqlite`
  const addon = createFakeWindowsSecurity()
  const security = { addon, userSid: FAKE_USER_SID }
  let owner = BUILTIN_ADMINISTRATORS_SID
  let trustee = FAKE_USER_SID
  addon.pinPath = () => ({
    owner,
    ino: 1n,
    dacl: { protected: true, aces: [{ sid: trustee, type: 0, flags: 3, mask: 0x1f01ff }] },
    close() {}
  })
  const lease = pinWindowsDatabase(file, security)
  expect(lease.check).not.toThrow()
  lease.close()
  owner = 'S-1-5-21-9-8-7-2002'
  expect(() => pinWindowsDatabase(file, security)).toThrow('unavailable')
  owner = BUILTIN_ADMINISTRATORS_SID
  trustee = 'S-1-5-21-9-8-7-2002'
  expect(() => pinWindowsDatabase(file, security)).toThrow('unavailable')
})
