import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { gt } from 'semver'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { upgradeDirectory } from '../../../shared/loupist/upgrade/compatibility'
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

const receiptPath = (userData: string): string =>
  join(userData, upgradeDirectory, 'cached-download.json')

export async function saveCachedDownloadReceipt(
  userData: string,
  record: VerifiedMacDownloadRecord
): Promise<void> {
  const root = join(userData, upgradeDirectory)
  const created = await mkdir(root, { recursive: true, mode: 0o700 })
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
  await unlink(receiptPath(userData)).catch(() => undefined)
}

export async function loadVerifiedCachedDownload(
  userData: string,
  cacheDir: string,
  currentVersion: string
): Promise<{ release: Release; zipPath: string; record: VerifiedMacDownloadRecord } | null> {
  const path = receiptPath(userData)
  let record: VerifiedMacDownloadRecord
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 4096) {
      await clearCachedDownloadReceipt(userData)
      return null
    }
    const parsed = cachedRecordSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    if (!parsed.success) {
      await clearCachedDownloadReceipt(userData)
      return null
    }
    record = parsed.data
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    await clearCachedDownloadReceipt(userData)
    return null
  }
  if (!stableVersion.test(currentVersion) || !gt(record.version, currentVersion)) {
    await clearCachedDownloadReceipt(userData)
    return null
  }
  const zipPath = join(cacheDir, 'pending', `Loupist-${record.version}-macOS-arm64.zip`)
  try {
    await verifyMacCache(cacheDir)
    await verifyMacZip(
      zipPath,
      { sha256: record.sha256, size: record.size, manifestSha256: record.manifestSha256 },
      record.sha512
    )
  } catch {
    await clearCachedDownloadReceipt(userData)
    await rm(zipPath, { force: true }).catch(() => undefined)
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
