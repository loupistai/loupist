import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MacAssets } from './release'

export type VerifiedZipSnapshot = {
  fd: FileHandle
  size: number
  close: () => Promise<void>
}

const CHUNK_SIZE = 64 * 1024

function hasExpectedUid(uid: number): boolean {
  return process.platform === 'win32' || uid === process.getuid?.()
}

async function verifyHandleDigest(
  handle: FileHandle,
  assets: MacAssets,
  expectedSha512: string
): Promise<void> {
  const info = await handle.stat()
  if (!info.isFile() || info.size !== assets.size) {
    throw new Error('Incomplete Loupist update')
  }
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE)
  let readOffset = 0
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readOffset)
    if (bytesRead === 0) {
      break
    }
    readOffset += bytesRead
    if (readOffset > assets.size) {
      throw new Error('Incomplete Loupist update')
    }
    const slice = buffer.subarray(0, bytesRead)
    sha256.update(slice)
    sha512.update(slice)
  }
  if (
    readOffset !== assets.size ||
    sha256.digest('hex') !== assets.sha256 ||
    sha512.digest('base64') !== expectedSha512
  ) {
    throw new Error('Loupist update checksum mismatch')
  }
}

export async function openVerifiedMacZipSnapshot(
  path: string,
  assets: MacAssets,
  expectedSha512: string
): Promise<VerifiedZipSnapshot> {
  const openFlags =
    process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW
  const snapFlags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_RDWR |
    (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
  let srcHandle: FileHandle | undefined = await open(path, openFlags)
  let snapDir: string | undefined
  let snapPath: string | undefined
  let snapHandle: FileHandle | undefined
  try {
    const file = await srcHandle.stat()
    if (!file.isFile() || !hasExpectedUid(file.uid) || file.size !== assets.size) {
      throw new Error('Incomplete Loupist update')
    }
    snapDir = await mkdtemp(join(tmpdir(), 'loupist-zip-snap-'))
    snapPath = join(snapDir, 'verified.zip')
    snapHandle = await open(snapPath, snapFlags, 0o600)
    // Unlink before copying on POSIX so no concurrent writer can modify the snapshot by path.
    if (process.platform !== 'win32') {
      await unlink(snapPath)
      snapPath = undefined
      await rmdir(snapDir)
      snapDir = undefined
    }
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE)
    let srcOffset = 0
    let dstOffset = 0
    while (true) {
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, srcOffset)
      if (bytesRead === 0) {
        break
      }
      srcOffset += bytesRead
      if (srcOffset > assets.size) {
        throw new Error('Incomplete Loupist update')
      }
      let written = 0
      while (written < bytesRead) {
        const result = await snapHandle.write(buffer, written, bytesRead - written, dstOffset)
        written += result.bytesWritten
        dstOffset += result.bytesWritten
      }
    }
    await srcHandle.close().catch(() => undefined)
    srcHandle = undefined
    if (dstOffset !== assets.size) {
      throw new Error('Incomplete Loupist update')
    }
    await verifyHandleDigest(snapHandle, assets, expectedSha512)
    const pinned = snapHandle
    snapHandle = undefined
    let closed = false
    const cleanupDir = snapDir
    const cleanupPath = snapPath
    snapDir = undefined
    snapPath = undefined
    return {
      fd: pinned,
      size: assets.size,
      close: async () => {
        if (closed) {
          return
        }
        closed = true
        await pinned.close().catch(() => undefined)
        if (cleanupPath) {
          await unlink(cleanupPath).catch(() => undefined)
        }
        if (cleanupDir) {
          await rmdir(cleanupDir).catch(() => undefined)
        }
      }
    }
  } finally {
    await srcHandle?.close().catch(() => undefined)
    await snapHandle?.close().catch(() => undefined)
    if (snapPath) {
      await unlink(snapPath).catch(() => undefined)
    }
    if (snapDir) {
      await rmdir(snapDir).catch(() => undefined)
    }
  }
}

export type SnapshotStreamResponse = {
  destroyed: boolean
  writeHead: (statusCode: number, headers: Record<string, string | number>) => unknown
  write: (chunk: Buffer) => boolean
  end: () => unknown
  destroy: () => unknown
  on: (event: 'close' | 'error', listener: () => void) => unknown
  once: (event: 'drain' | 'finish' | 'close' | 'error', listener: () => void) => unknown
  off: (event: 'drain' | 'finish' | 'close' | 'error', listener: () => void) => unknown
}

export async function streamZipSnapshot(
  snapshot: VerifiedZipSnapshot,
  response: SnapshotStreamResponse,
  onComplete: (servedBytes: number, failed: boolean) => void
): Promise<void> {
  let offset = 0
  let failed = false
  let finished = false
  let prematureClose = false
  const onClose = (): void => {
    if (!finished) {
      prematureClose = true
    }
  }
  const onError = (): void => {
    failed = true
  }
  response.on('close', onClose)
  response.on('error', onError)
  response.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': snapshot.size
  })
  try {
    while (offset < snapshot.size) {
      if (response.destroyed || failed || prematureClose) {
        failed = true
        break
      }
      // Allocate an independent buffer per write so Node never reads mutated bytes asynchronously.
      const toRead = Math.min(CHUNK_SIZE, snapshot.size - offset)
      const chunk = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await snapshot.fd.read(chunk, 0, toRead, offset)
      if (response.destroyed || failed || prematureClose) {
        failed = true
        break
      }
      if (bytesRead === 0) {
        failed = true
        break
      }
      offset += bytesRead
      const slice = bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead)
      if (!response.write(slice)) {
        await new Promise<void>((resolve) => {
          const cleanup = (): void => {
            response.off('drain', onDrain)
            response.off('close', onWaitClose)
            response.off('error', onWaitError)
            resolve()
          }
          const onDrain = (): void => cleanup()
          const onWaitClose = (): void => {
            prematureClose = !finished
            cleanup()
          }
          const onWaitError = (): void => {
            failed = true
            cleanup()
          }
          response.once('drain', onDrain)
          response.once('close', onWaitClose)
          response.once('error', onWaitError)
        })
      }
    }
    if (!failed && !prematureClose && offset === snapshot.size) {
      await new Promise<void>((resolve) => {
        const cleanup = (): void => {
          response.off('finish', onFinish)
          response.off('close', onEndClose)
          response.off('error', onEndError)
          resolve()
        }
        const onFinish = (): void => {
          finished = true
          cleanup()
        }
        const onEndClose = (): void => {
          if (!finished) {
            prematureClose = true
          }
          cleanup()
        }
        const onEndError = (): void => {
          failed = true
          cleanup()
        }
        response.once('finish', onFinish)
        response.once('close', onEndClose)
        response.once('error', onEndError)
        response.end()
      })
    } else {
      failed = true
      response.destroy()
    }
  } catch {
    failed = true
    response.destroy()
  } finally {
    response.off('close', onClose)
    response.off('error', onError)
  }
  onComplete(offset, failed || !finished || prematureClose)
}
