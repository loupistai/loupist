import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

// Darwin O_EXLOCK is an ABI constant absent from Node's fs.constants (matches darwin-port-scan-lock.ts).
const DARWIN_O_EXLOCK = 0x20
const RECLAIM_LOCK_NAME = 'install.reclaim.lock'
const RECLAIM_LOCK_RETRY_MS = 50
const RECLAIM_LOCK_ATTEMPTS = 20

const fallbackQueues = new Map<string, Promise<void>>()

async function verifyPrivateCoordDir(coordinationDir: string) {
  const dir = await lstat(coordinationDir)
  const expectedUid = process.getuid?.()
  if (!dir.isDirectory()) {
    throw new Error('ShipIt coordination directory is unsafe.')
  }
  if (process.platform !== 'win32' && expectedUid !== undefined && dir.uid !== expectedUid) {
    throw new Error('ShipIt coordination directory owner mismatch.')
  }
  return { dir, expectedUid }
}

async function verifyReclaimLockFile(
  handle: FileHandle,
  lockPath: string,
  dirDev: number,
  expectedUid: number | undefined
): Promise<void> {
  const file = await handle.stat()
  const entry = await lstat(lockPath)
  if (!file.isFile() || file.nlink !== 1 || entry.dev !== file.dev || entry.ino !== file.ino) {
    throw new Error('ShipIt reclaim lock file is unsafe.')
  }
  if (
    process.platform !== 'win32' &&
    (file.dev !== dirDev ||
      (expectedUid !== undefined && file.uid !== expectedUid) ||
      (file.mode & 0o7777) !== 0o600)
  ) {
    throw new Error('ShipIt reclaim lock file is unsafe.')
  }
}

async function acquireDarwinReclaimLock(
  coordinationDir: string,
  sleep: (ms: number) => Promise<void>
): Promise<(() => Promise<void>) | null> {
  const { dir, expectedUid } = await verifyPrivateCoordDir(coordinationDir)
  const lockPath = join(coordinationDir, RECLAIM_LOCK_NAME)
  const flags =
    constants.O_CREAT |
    constants.O_RDWR |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK |
    DARWIN_O_EXLOCK
  for (let attempt = 0; attempt < RECLAIM_LOCK_ATTEMPTS; attempt++) {
    let handle: FileHandle
    try {
      handle = await open(lockPath, flags, 0o600)
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : ''
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK') {
        if (attempt + 1 < RECLAIM_LOCK_ATTEMPTS) {
          await sleep(RECLAIM_LOCK_RETRY_MS)
          continue
        }
        return null
      }
      throw error
    }
    try {
      await verifyReclaimLockFile(handle, lockPath, dir.dev, expectedUid)
    } catch (error) {
      await handle.close().catch(() => undefined)
      throw error
    }
    // Never unlink install.reclaim.lock: closing releases the OS-held exclusive lock safely.
    let closed = false
    return async () => {
      if (closed) {
        return
      }
      closed = true
      await handle.close().catch(() => undefined)
    }
  }
  return null
}

async function acquireFallbackReclaimLock(
  coordinationDir: string
): Promise<(() => Promise<void>) | null> {
  const { dir, expectedUid } = await verifyPrivateCoordDir(coordinationDir)
  const prev = fallbackQueues.get(coordinationDir) ?? Promise.resolve()
  const gate = Promise.withResolvers<void>()
  const next = prev.then(() => gate.promise)
  fallbackQueues.set(coordinationDir, next)
  await prev
  const lockPath = join(coordinationDir, RECLAIM_LOCK_NAME)
  const flags =
    constants.O_CREAT | constants.O_RDWR | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
  let handle: FileHandle | undefined
  try {
    handle = await open(lockPath, flags, 0o600)
    await verifyReclaimLockFile(handle, lockPath, dir.dev, expectedUid)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    gate.resolve()
    if (fallbackQueues.get(coordinationDir) === next) {
      fallbackQueues.delete(coordinationDir)
    }
    throw error
  }
  let closed = false
  return async () => {
    if (closed) {
      return
    }
    closed = true
    await handle?.close().catch(() => undefined)
    gate.resolve()
    if (fallbackQueues.get(coordinationDir) === next) {
      fallbackQueues.delete(coordinationDir)
    }
  }
}

export async function acquireShipItReclaimLock(
  coordinationDir: string,
  sleep: (ms: number) => Promise<void>
): Promise<(() => Promise<void>) | null> {
  if (process.platform === 'darwin') {
    return acquireDarwinReclaimLock(coordinationDir, sleep)
  }
  return acquireFallbackReclaimLock(coordinationDir)
}
