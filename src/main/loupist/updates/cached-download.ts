import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { gt } from 'semver'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { upgradeDirectory, verify } from '../../../shared/loupist/upgrade/compatibility'
import { syncDirectory, writeFileDurable } from '../../filesystem/durable-file-write'
import { stableVersion } from './policy'
import { verifyMacCache, verifyMacZip } from './mac-release'
import type { Release } from './release'
import type { VerifiedMacDownloadRecord } from './verified-download'

const cachedRecordSchema = lazyZodSchema(() => {
  const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
  const sha512Base64 = z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/)
  return z.strictObject({
    version: z.string().regex(stableVersion),
    sha256: sha256Hex,
    sha512: sha512Base64,
    size: z
      .int()
      .positive()
      .max(2 ** 31),
    manifestSha256: sha256Hex,
    dmgSha256: sha256Hex.optional(),
    dmgSize: z
      .int()
      .positive()
      .max(2 ** 31)
      .optional()
  })
})

const VERSIONED_MAC_ZIP_RE = /^Loupist-\d+\.\d+\.\d+-macOS-arm64\.zip$/

const receiptPath = (userData: string): string =>
  join(userData, upgradeDirectory, 'cached-download.json')

async function verifyPrivateUpgradeDir(userData: string): Promise<number | undefined> {
  const root = join(userData, upgradeDirectory)
  const info = await lstat(root)
  if (process.platform === 'win32') {
    verify(info.isDirectory())
    return undefined
  }
  verify(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0)
  return info.uid
}

async function safeClearReceipt(userData: string): Promise<void> {
  try {
    const uid = await verifyPrivateUpgradeDir(userData)
    const file = receiptPath(userData)
    const stat = await lstat(file)
    if (
      stat.isFile() &&
      (process.platform === 'win32' || (stat.uid === uid && (stat.mode & 0o077) === 0))
    ) {
      await unlink(file)
    }
  } catch {
    // Never unlink through a missing, symlinked, or foreign-owned directory.
  }
}

export async function saveCachedDownloadReceipt(
  userData: string,
  record: VerifiedMacDownloadRecord
): Promise<void> {
  const root = join(userData, upgradeDirectory)
  const created = await mkdir(root, { recursive: true, mode: 0o700 })
  await verifyPrivateUpgradeDir(userData)
  if (created) {
    await syncDirectory(userData)
  }
  await writeFileDurable(
    join(root, randomUUID()),
    receiptPath(userData),
    JSON.stringify(record),
    0o600
  )
}

export async function clearCachedDownloadReceipt(userData: string): Promise<void> {
  await safeClearReceipt(userData)
}

export async function pruneSupersededCachedZips(
  cacheDir: string,
  keepFileName: string
): Promise<void> {
  try {
    await verifyMacCache(cacheDir)
  } catch {
    return
  }
  const pendingDir = join(cacheDir, 'pending')
  const entries = await readdir(pendingDir, { withFileTypes: true }).catch(() => null)
  if (!entries) {
    return
  }
  const expectedUid = process.getuid?.()
  for (const entry of entries) {
    if (
      entry.isSymbolicLink() ||
      !entry.isFile() ||
      !VERSIONED_MAC_ZIP_RE.test(entry.name) ||
      entry.name === keepFileName
    ) {
      continue
    }
    const candidate = join(pendingDir, entry.name)
    try {
      const stat = await lstat(candidate)
      if (
        stat.isFile() &&
        (process.platform === 'win32' || expectedUid === undefined || stat.uid === expectedUid)
      ) {
        await unlink(candidate)
      }
    } catch {
      // Ignore transient races while pruning superseded cache archives.
    }
  }
}

export async function loadVerifiedCachedDownload(
  userData: string,
  cacheDir: string,
  currentVersion: string
): Promise<{ release: Release; zipPath: string; record: VerifiedMacDownloadRecord } | null> {
  const path = receiptPath(userData)
  let record: VerifiedMacDownloadRecord
  try {
    const dirUid = await verifyPrivateUpgradeDir(userData)
    const stat = await lstat(path)
    if (
      !stat.isFile() ||
      stat.size > 4096 ||
      (process.platform !== 'win32' && (stat.uid !== dirUid || (stat.mode & 0o077) !== 0))
    ) {
      await safeClearReceipt(userData)
      return null
    }
    const parsed = cachedRecordSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    if (!parsed.success) {
      await safeClearReceipt(userData)
      return null
    }
    record = parsed.data
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    await safeClearReceipt(userData)
    return null
  }
  if (!stableVersion.test(currentVersion) || !gt(record.version, currentVersion)) {
    await safeClearReceipt(userData)
    return null
  }
  try {
    await verifyMacCache(cacheDir)
  } catch {
    // Never unlink zipPath when cache confinement failed (parent may be a symlink).
    await safeClearReceipt(userData)
    return null
  }
  const zipPath = join(cacheDir, 'pending', `Loupist-${record.version}-macOS-arm64.zip`)
  try {
    await verifyMacZip(
      zipPath,
      { sha256: record.sha256, size: record.size, manifestSha256: record.manifestSha256 },
      record.sha512
    )
  } catch {
    await safeClearReceipt(userData)
    try {
      await verifyMacCache(cacheDir)
      const stat = await lstat(zipPath)
      if (stat.isFile() && (process.platform === 'win32' || stat.uid === process.getuid?.())) {
        await unlink(zipPath)
      }
    } catch {
      // Leave path untouched if confinement or file type changed.
    }
    return null
  }
  return {
    release: {
      version: record.version,
      mac: {
        sha256: record.sha256,
        size: record.size,
        manifestSha256: record.manifestSha256,
        ...(record.dmgSha256 ? { dmgSha256: record.dmgSha256 } : {}),
        ...(record.dmgSize ? { dmgSize: record.dmgSize } : {})
      }
    },
    zipPath,
    record
  }
}
