import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  prepareShipItStaging,
  releaseOwnShipItOwner,
  shipItInstallLockPath,
  shipItStagingOwnersDir
} from './shipit-leftover-recovery'
import { registerShipItOwner } from './shipit-owner-lock'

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

it('acquires install.lock and registers an owner even when cache is empty', async () => {
  const result = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: process.pid,
    execPath: '/Applications/Loupist.app/Contents/MacOS/Loupist',
    isProcessAlive: () => true,
    listProcesses: async () => ''
  })
  expect(result.kind).toBe('clean')
  if (result.kind === 'clean') {
    expect(result.releaseOwner).toBeTypeOf('function')
    const ownerPath = join(shipItStagingOwnersDir(coordinationDir), String(process.pid))
    expect(existsSync(ownerPath)).toBe(true)
    expect(existsSync(shipItInstallLockPath(coordinationDir))).toBe(false)
    await result.releaseOwner?.()
    expect(existsSync(ownerPath)).toBe(false)
  }
})

it('reclaims a stale corrupt 0-byte install.lock after the grace window', async () => {
  await mkdir(coordinationDir, { recursive: true })
  const lockPath = shipItInstallLockPath(coordinationDir)
  await writeFile(lockPath, '')
  const past = new Date('2020-01-01T00:00:00.000Z')
  await utimes(lockPath, past, past)
  await writeFile(join(cacheDir, 'ShipItState.plist'), 'state')
  await mkdir(join(cacheDir, 'update.LEGACY'), { recursive: true })
  await writeFile(join(cacheDir, 'update.LEGACY', 'file.txt'), 'old')

  const result = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: process.pid,
    registerOwner: false,
    isProcessAlive: () => false,
    listProcesses: async () => ''
  })
  expect(result).toEqual({ kind: 'recovered', removed: ['ShipItState.plist', 'update.LEGACY'] })
  expect(existsSync(join(cacheDir, 'update.LEGACY'))).toBe(false)
  expect(existsSync(join(cacheDir, 'ShipItState.plist'))).toBe(false)
  expect(existsSync(lockPath)).toBe(false)
})

it('reclaims an owner record whose PID was recycled to a different process identity', async () => {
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

  const result = await prepareShipItStaging({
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
  expect(result).toEqual({ kind: 'recovered', removed: ['ShipItState.plist'] })
  expect(existsSync(join(ownersDir, '4242'))).toBe(false)
})

it('skips without registering an owner when a matching live owner or active ShipIt exists', async () => {
  const ownersDir = shipItStagingOwnersDir(coordinationDir)
  await mkdir(ownersDir, { recursive: true })
  const liveOwnerPath = join(ownersDir, '5151')
  await writeFile(
    liveOwnerPath,
    JSON.stringify({
      pid: 5151,
      uid: process.getuid?.(),
      nonce: '22222222-2222-4222-8222-222222222222',
      startedAt: 'Mon Jan  1 00:00:00 2024',
      execPath: '/Applications/Loupist.app/Contents/MacOS/Loupist'
    })
  )
  await writeFile(join(cacheDir, 'ShipItState.plist'), 'active')

  const ownerLive = await prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: 6060,
    isProcessAlive: (pid) => pid === 5151,
    listProcesses: async () => '',
    inspectProcess: async (pid) =>
      pid === 5151
        ? {
            uid: process.getuid?.() ?? 0,
            startedAt: 'Mon Jan  1 00:00:00 2024',
            command: '/Applications/Loupist.app/Contents/MacOS/Loupist'
          }
        : null
  })
  expect(ownerLive).toEqual({ kind: 'skipped', reason: 'owner-live' })
  expect(existsSync(join(ownersDir, '6060'))).toBe(false)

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
})

it('treats legacy empty owner files conservatively when the PID is alive and verifies nonce on release', async () => {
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
