import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  inspectMacProcess,
  isLockOwnerStillLive,
  parseLockOwnerRecord,
  readBoundedRecordText,
  readInstallLockSnapshot,
  type InspectedProcess,
  type InstallLockSnapshot,
  type LockOwnerRecord
} from './shipit-process-record'

export { inspectMacProcess, type InspectedProcess }

export type ShipItOwnerLockDeps = {
  coordinationDir: string
  pid: number
  uid?: number
  execPath?: string
  isProcessAlive: (pid: number) => boolean
  inspectProcess?: (pid: number) => Promise<InspectedProcess | null>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const CORRUPT_LOCK_GRACE_MS = 2_000
const CORRUPT_LOCK_RETRY_MS = 100

export const shipItInstallLockPath = (coordinationDir: string): string =>
  join(coordinationDir, 'install.lock')
export const shipItStagingOwnersDir = (coordinationDir: string): string =>
  join(coordinationDir, 'shipit-staging-owners')

const isPidName = (name: string): boolean => /^[1-9]\d*$/.test(name)

async function buildOwnRecord(deps: ShipItOwnerLockDeps, nonce: string): Promise<LockOwnerRecord> {
  const uid = deps.uid ?? process.getuid?.()
  const proc = deps.inspectProcess ? await deps.inspectProcess(deps.pid).catch(() => null) : null
  const execPath = deps.execPath ?? (process.execPath || undefined)
  return {
    pid: deps.pid,
    ...(uid !== undefined ? { uid } : {}),
    nonce,
    ...(proc?.startedAt ? { startedAt: proc.startedAt } : {}),
    ...(execPath ? { execPath } : {})
  }
}

async function unlinkIfSameNonce(path: string, nonce: string): Promise<void> {
  const raw = await readBoundedRecordText(path)
  if (raw === null) {
    return
  }
  if (parseLockOwnerRecord(raw)?.nonce === nonce) {
    await unlink(path).catch(() => undefined)
  }
}

async function writeExclusiveFile(path: string, payload: string): Promise<void> {
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(payload)
  } finally {
    await handle.close()
  }
}

async function tryAtomicLinkLock(path: string, payload: string, nonce: string): Promise<boolean> {
  const temp = `${path}.${nonce}.tmp`
  try {
    await writeExclusiveFile(temp, payload)
    await link(temp, path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      return false
    }
    throw error
  } finally {
    await unlink(temp).catch(() => undefined)
  }
}

async function acquireReclaimMutex(
  reclaimPath: string,
  payload: string,
  nonce: string,
  deps: ShipItOwnerLockDeps
): Promise<(() => Promise<void>) | null> {
  const now = deps.now ?? Date.now
  if (await tryAtomicLinkLock(reclaimPath, payload, nonce)) {
    return () => unlinkIfSameNonce(reclaimPath, nonce)
  }
  const snap = await readInstallLockSnapshot(reclaimPath)
  if (snap.missing || snap.unreadable) {
    return null
  }
  const holder = snap.raw !== null ? parseLockOwnerRecord(snap.raw) : null
  if (holder && (await isLockOwnerStillLive(holder, deps.isProcessAlive, deps.inspectProcess))) {
    return null
  }
  if (!holder && (snap.mtimeMs === null || now() - snap.mtimeMs < CORRUPT_LOCK_GRACE_MS)) {
    return null
  }
  await unlink(reclaimPath).catch(() => undefined)
  return (await tryAtomicLinkLock(reclaimPath, payload, nonce))
    ? () => unlinkIfSameNonce(reclaimPath, nonce)
    : null
}

async function waitThroughEmptyLockGrace(
  path: string,
  initial: InstallLockSnapshot,
  now: () => number,
  sleep: (ms: number) => Promise<void>
): Promise<InstallLockSnapshot> {
  let snap = initial
  while (!snap.missing && !snap.unreadable && snap.raw !== null && snap.raw.trim() === '') {
    if (snap.mtimeMs === null) {
      return snap
    }
    const remaining = CORRUPT_LOCK_GRACE_MS - (now() - snap.mtimeMs)
    if (remaining <= 0) {
      return snap
    }
    await sleep(Math.min(CORRUPT_LOCK_RETRY_MS, remaining))
    snap = await readInstallLockSnapshot(path)
  }
  return snap
}

const sameFileIdentity = (a: InstallLockSnapshot, b: InstallLockSnapshot): boolean =>
  a.dev !== undefined && a.ino !== undefined && a.dev === b.dev && a.ino === b.ino

export async function acquireShipItInstallLock(
  deps: ShipItOwnerLockDeps
): Promise<(() => Promise<void>) | null> {
  const path = shipItInstallLockPath(deps.coordinationDir)
  const reclaimPath = `${path}.reclaim`
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  await mkdir(deps.coordinationDir, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 3; attempt++) {
    const nonce = randomUUID()
    const payload = JSON.stringify(await buildOwnRecord(deps, nonce))
    if (await tryAtomicLinkLock(path, payload, nonce)) {
      return async () => {
        await unlinkIfSameNonce(path, nonce)
      }
    }
    const rawSnapshot = await readInstallLockSnapshot(path)
    if (rawSnapshot.missing) {
      continue
    }
    if (rawSnapshot.unreadable) {
      return null
    }
    const snapshot = await waitThroughEmptyLockGrace(path, rawSnapshot, now, sleep)
    if (snapshot.missing) {
      continue
    }
    if (snapshot.unreadable) {
      return null
    }
    const holder = snapshot.raw !== null ? parseLockOwnerRecord(snapshot.raw) : null
    if (holder && (await isLockOwnerStillLive(holder, deps.isProcessAlive, deps.inspectProcess))) {
      return null
    }
    if (
      !holder &&
      (snapshot.mtimeMs === null || now() - snapshot.mtimeMs < CORRUPT_LOCK_GRACE_MS)
    ) {
      return null
    }
    const releaseReclaim = await acquireReclaimMutex(reclaimPath, payload, nonce, deps)
    if (!releaseReclaim) {
      continue
    }
    try {
      const current = await readInstallLockSnapshot(path)
      if (!current.missing && !current.unreadable && sameFileIdentity(snapshot, current)) {
        const currentHolder = current.raw !== null ? parseLockOwnerRecord(current.raw) : null
        const stillLive =
          currentHolder !== null &&
          (await isLockOwnerStillLive(currentHolder, deps.isProcessAlive, deps.inspectProcess))
        const stillCorruptPastGrace =
          currentHolder === null &&
          current.mtimeMs !== null &&
          now() - current.mtimeMs >= CORRUPT_LOCK_GRACE_MS
        if (!stillLive && (currentHolder !== null || stillCorruptPastGrace)) {
          await unlink(path).catch(() => undefined)
        }
      }
    } finally {
      await releaseReclaim()
    }
  }
  return null
}

const ownOwners = new Set<{ coordinationDir: string; pid: number; nonce: string }>()

export async function registerShipItOwner(deps: ShipItOwnerLockDeps): Promise<() => Promise<void>> {
  const dir = shipItStagingOwnersDir(deps.coordinationDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const nonce = randomUUID()
  const record = await buildOwnRecord(deps, nonce)
  const target = join(dir, String(deps.pid))
  const temp = `${target}.${nonce}.tmp`
  try {
    await writeExclusiveFile(temp, JSON.stringify(record))
    await rename(temp, target)
  } finally {
    await unlink(temp).catch(() => undefined)
  }
  const entry = { coordinationDir: deps.coordinationDir, pid: deps.pid, nonce }
  ownOwners.add(entry)
  let released = false
  return async () => {
    if (released) {
      return
    }
    released = true
    ownOwners.delete(entry)
    await unlinkIfSameNonce(target, nonce)
  }
}

export async function releaseOwnShipItOwner(
  coordinationDir: string,
  pid: number,
  nonce: string
): Promise<void> {
  await unlinkIfSameNonce(join(shipItStagingOwnersDir(coordinationDir), String(pid)), nonce)
  for (const entry of ownOwners) {
    if (entry.coordinationDir === coordinationDir && entry.pid === pid && entry.nonce === nonce) {
      ownOwners.delete(entry)
    }
  }
}

export async function releaseThisProcessShipItOwners(): Promise<void> {
  const entries = [...ownOwners]
  ownOwners.clear()
  await Promise.allSettled(
    entries.map((entry) =>
      unlinkIfSameNonce(
        join(shipItStagingOwnersDir(entry.coordinationDir), String(entry.pid)),
        entry.nonce
      )
    )
  )
}

export async function otherLiveShipItOwners(deps: ShipItOwnerLockDeps): Promise<number[]> {
  const dir = shipItStagingOwnersDir(deps.coordinationDir)
  const live: number[] = []
  const expectedUid = deps.uid ?? process.getuid?.()
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  })
  for (const name of names) {
    if (!isPidName(name)) {
      continue
    }
    const pid = Number(name)
    if (pid === deps.pid) {
      continue
    }
    const path = join(dir, name)
    if (!deps.isProcessAlive(pid)) {
      await unlink(path).catch(() => undefined)
      continue
    }
    const raw = await readBoundedRecordText(path)
    if (raw === null) {
      live.push(pid)
      continue
    }
    if (raw.trim() === '') {
      const proc = deps.inspectProcess ? await deps.inspectProcess(pid).catch(() => null) : null
      if (proc && expectedUid !== undefined && proc.uid !== expectedUid) {
        await unlink(path).catch(() => undefined)
      } else {
        live.push(pid)
      }
      continue
    }
    const record = parseLockOwnerRecord(raw)
    if (!record || record.pid !== pid) {
      await unlink(path).catch(() => undefined)
      continue
    }
    if (await isLockOwnerStillLive(record, deps.isProcessAlive, deps.inspectProcess)) {
      live.push(pid)
    } else if (record.nonce) {
      await unlinkIfSameNonce(path, record.nonce)
    } else {
      await unlink(path).catch(() => undefined)
    }
  }
  return live
}
