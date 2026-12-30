import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MacAssets } from './release'

export type VerifiedZipSnapshot = {
  fd: FileHandle
  size: number
  close: () => Promise<void>
}

function hasExpectedUid(uid: number): boolean {
  return process.platform === 'win32' || uid === process.getuid?.()
}

export async function openVerifiedMacZipSnapshot(
  path: string,
  assets: MacAssets,
  expectedSha512: string
): Promise<VerifiedZipSnapshot> {
  const openFlags =
    process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW
  const srcHandle = await open(path, openFlags)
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
    snapHandle = await open(
      snapPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
      0o600
    )
    const sha256 = createHash('sha256')
    const sha512 = createHash('sha512')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let total = 0
    while (true) {
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) {
        break
      }
      total += bytesRead
      if (total > assets.size) {
        throw new Error('Incomplete Loupist update')
      }
      const slice = buffer.subarray(0, bytesRead)
      sha256.update(slice)
      sha512.update(slice)
      let written = 0
      while (written < bytesRead) {
        const result = await snapHandle.write(slice, written, bytesRead - written, null)
        written += result.bytesWritten
      }
    }
    if (
      total !== assets.size ||
      sha256.digest('hex') !== assets.sha256 ||
      sha512.digest('base64') !== expectedSha512
    ) {
      throw new Error('Loupist update checksum mismatch')
    }
    if (process.platform !== 'win32') {
      await unlink(snapPath)
      snapPath = undefined
      await rmdir(snapDir)
      snapDir = undefined
    }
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
    await srcHandle.close().catch(() => undefined)
    await snapHandle?.close().catch(() => undefined)
    if (snapPath) {
      await unlink(snapPath).catch(() => undefined)
    }
    if (snapDir) {
      await rmdir(snapDir).catch(() => undefined)
    }
  }
}

export async function streamZipSnapshot(
  snapshot: VerifiedZipSnapshot,
  response: ServerResponse,
  onComplete: (servedBytes: number, failed: boolean) => void
): Promise<void> {
  const chunk = Buffer.allocUnsafe(64 * 1024)
  let offset = 0
  let failed = false
  response.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': snapshot.size
  })
  try {
    while (offset < snapshot.size) {
      if (response.destroyed) {
        failed = true
        break
      }
      const { bytesRead } = await snapshot.fd.read(chunk, 0, chunk.length, offset)
      if (bytesRead === 0) {
        failed = true
        break
      }
      offset += bytesRead
      if (!response.write(chunk.subarray(0, bytesRead))) {
        await new Promise<void>((resolve) => {
          const done = (): void => resolve()
          response.once('drain', done)
          response.once('close', done)
        })
      }
    }
    if (!failed && offset === snapshot.size) {
      await new Promise<void>((resolve) => {
        response.once('finish', () => resolve())
        response.once('close', () => resolve())
        response.end()
      })
    } else {
      response.destroy()
    }
  } catch {
    failed = true
    response.destroy()
  }
  onComplete(offset, failed)
}
