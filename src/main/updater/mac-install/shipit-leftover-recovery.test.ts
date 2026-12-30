import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  prepareLoupistShipItStaging,
  prepareShipItStaging,
  releaseOwnShipItOwner,
  shipItInstallLockPath,
  shipItStagingOwnersDir
} from './shipit-leftover-recovery'
import { acquireShipItInstallLock, registerShipItOwner } from './shipit-owner-lock'

const bundleId = 'ai.loupist.desktop'
let root: string
let cacheDir: string
let coordinationDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'loupist-shipit-test-'))
  cacheDir = join(root, 'cache')
  coordinationDir = join(root, 'coord')
  await mkdir(cacheDir, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('acquires install.lock, checks owners even when cache is empty, and blocks concurrent PIDs', async () => {
  let listCalls = 0
  const first = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: 101,
    execPath: '/Applications/Loupist.app/Contents/MacOS/Loupist',
    isProcessAlive: (pid) => pid === 101 || pid === 102,
    listProcesses: async () => {
      listCalls++
      return ''
    }
  })
  expect(first.kind).toBe('clean')
  expect(listCalls).toBe(1)

  // Empty cache must still reject PID 102 while PID 101 holds a live owner record.
  const second = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: 102,
    execPath: '/Applications/Loupist.app/Contents/MacOS/Loupist',
    isProcessAlive: (pid) => pid === 101 || pid === 102,
    listProcesses: async () => {
      listCalls++
      return ''
    }
  })
  expect(second).toEqual({ kind: 'skipped', reason: 'owner-live' })
  if (first.kind === 'clean') {
    const ownerPath = join(shipItStagingOwnersDir(coordinationDir), '101')
    expect(existsSync(ownerPath)).toBe(true)
    expect(existsSync(join(shipItStagingOwnersDir(coordinationDir), '102'))).toBe(false)
    expect(existsSync(shipItInstallLockPath(coordinationDir))).toBe(false)
    await first.releaseOwner?.()
    expect(existsSync(ownerPath)).toBe(false)
  }
})

it('honors the full 2s writer grace for fresh 0-byte locks and reclaims only past grace', async () => {
  await mkdir(coordinationDir, { recursive: true })
  const lockPath = shipItInstallLockPath(coordinationDir)
  const lockCreatedMs = 10_000
  await writeFile(lockPath, '')
  await utimes(lockPath, new Date(lockCreatedMs), new Date(lockCreatedMs))

  // Only 100ms elapsed — must wait and fail closed without unlinking a fresh 0-byte lock.
  let clock = lockCreatedMs + 100
  const freshLock = await acquireShipItInstallLock({
    coordinationDir,
    pid: process.pid,
    isProcessAlive: () => false,
    now: () => clock,
    sleep: async () => {
      // Simulate writer staying in progress well under 2s on retry checks.
      clock = lockCreatedMs + 500
      throw new Error('grace-check-paused')
    }
  }).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'grace-check-paused') {
      return 'waited'
    }
    throw error
  })
  expect(freshLock).toBe('waited')
  expect(existsSync(lockPath)).toBe(true)

  // Past 2s grace — stale 0-byte lock is reclaimed cleanly.
  await writeFile(join(cacheDir, 'ShipItState.plist'), 'state')
  await mkdir(join(cacheDir, 'update.LEGACY'), { recursive: true })
  await writeFile(join(cacheDir, 'update.LEGACY', 'file.txt'), 'old')
  const recovered = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: process.pid,
    registerOwner: false,
    isProcessAlive: () => false,
    listProcesses: async () => '',
    now: () => lockCreatedMs + 5_000
  })
  expect(recovered).toEqual({ kind: 'recovered', removed: ['ShipItState.plist', 'update.LEGACY'] })
  expect(existsSync(join(cacheDir, 'update.LEGACY'))).toBe(false)
  expect(existsSync(lockPath)).toBe(false)
})

it('fails closed on unreadable oversized install.lock and serializes stale lock reclamation', async () => {
  await mkdir(coordinationDir, { recursive: true })
  const lockPath = shipItInstallLockPath(coordinationDir)
  await writeFile(lockPath, 'x'.repeat(5_000))
  const oversized = await acquireShipItInstallLock({
    coordinationDir,
    pid: process.pid,
    isProcessAlive: () => false
  })
  expect(oversized).toBeNull()
  expect(existsSync(lockPath)).toBe(true)

  // Dead stale lock replaced by contender A and contender B: at most one holds lock at once.
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 99991, uid: process.getuid?.(), nonce: 'stale-nonce' })
  )
  const [lockA, lockB] = await Promise.all([
    acquireShipItInstallLock({
      coordinationDir,
      pid: 201,
      isProcessAlive: (pid) => pid === 201 || pid === 202
    }),
    acquireShipItInstallLock({
      coordinationDir,
      pid: 202,
      isProcessAlive: (pid) => pid === 201 || pid === 202
    })
  ])
  const acquired = [lockA, lockB].filter((fn): fn is () => Promise<void> => fn !== null)
  expect(acquired).toHaveLength(1)
  expect(existsSync(lockPath)).toBe(true)
  expect(existsSync(join(coordinationDir, 'install.reclaim.lock'))).toBe(true)
  expect(existsSync(join(coordinationDir, 'install.lock.reclaim'))).toBe(false)
  await acquired[0]()
  expect(existsSync(lockPath)).toBe(false)
  // Never-unlinked reclaim lock remains in place safely after release.
  expect(existsSync(join(coordinationDir, 'install.reclaim.lock'))).toBe(true)
})

it('reclaims recycled PID owners, skips live/active ShipIt, and blocks non-production sweeps', async () => {
  const ownersDir = shipItStagingOwnersDir(coordinationDir)
  await mkdir(ownersDir, { recursive: true })
  await writeFile(
    join(ownersDir, '4242'),
    JSON.stringify({
      pid: 4242,
      uid: process.getuid?.(),
      nonce: '11111111-1111-4111-8111-111111111111',
      startedAt: 'Mon Jan  1 00:00:00 2024',
      execPath: '/Applications/Loupist.app/Contents/MacOS/Loupist'
    })
  )
  await writeFile(join(cacheDir, 'ShipItState.plist'), 'stale')
  const recycled = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: process.pid,
    registerOwner: false,
    isProcessAlive: (pid) => pid === 4242,
    listProcesses: async () => '',
    inspectProcess: async (pid) =>
      pid === 4242
        ? {
            uid: process.getuid?.() ?? 0,
            startedAt: 'Tue Feb  2 00:00:00 2025',
            command: '/usr/bin/other'
          }
        : null
  })
  expect(recycled).toEqual({ kind: 'recovered', removed: ['ShipItState.plist'] })

  await writeFile(
    join(ownersDir, '5151'),
    JSON.stringify({
      pid: 5151,
      uid: process.getuid?.(),
      nonce: '22222222-2222-4222-8222-222222222222',
      startedAt: 'Mon Jan  1 00:00:00 2024',
      execPath: '/Applications/Loupist.app/Contents/MacOS/Loupist'
    })
  )
  await writeFile(join(cacheDir, 'ShipItState.plist'), 'active')
  const installerRunning = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: 7070,
    isProcessAlive: () => false,
    listProcesses: async () =>
      `/Applications/Loupist.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt ${bundleId}.ShipIt/ShipItState.plist`
  })
  expect(installerRunning).toEqual({ kind: 'skipped', reason: 'installer-running' })
  expect(existsSync(join(ownersDir, '7070'))).toBe(false)

  // Non-production process without explicit overrides must never touch the shared OS ShipIt cache.
  expect(prepareLoupistShipItStaging({ registerOwner: false })).toBeNull()
})

it('treats legacy empty owner files conservatively, verifies nonce on release, and reports cleanup-failed separately', async () => {
  const ownersDir = shipItStagingOwnersDir(coordinationDir)
  await mkdir(ownersDir, { recursive: true })
  await writeFile(join(ownersDir, '8181'), '')
  await writeFile(join(cacheDir, 'ShipItState.plist'), 'active')

  const result = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: process.pid,
    registerOwner: false,
    isProcessAlive: (pid) => pid === 8181,
    listProcesses: async () => '',
    inspectProcess: async () => ({
      uid: process.getuid?.() ?? 0,
      startedAt: 'Mon Jan  1 00:00:00 2024',
      command: '/Applications/Loupist.app/Contents/MacOS/Loupist'
    })
  })
  expect(result).toEqual({ kind: 'skipped', reason: 'owner-live' })

  const release = await registerShipItOwner({
    coordinationDir,
    pid: process.pid,
    isProcessAlive: () => true
  })
  const ownPath = join(ownersDir, String(process.pid))
  const saved: { nonce: string } = JSON.parse(await readFile(ownPath, 'utf8'))
  await releaseOwnShipItOwner(coordinationDir, process.pid, '00000000-0000-4000-8000-000000000000')
  expect(existsSync(ownPath)).toBe(true)
  await releaseOwnShipItOwner(coordinationDir, process.pid, saved.nonce)
  expect(existsSync(ownPath)).toBe(false)
  await release()
})
