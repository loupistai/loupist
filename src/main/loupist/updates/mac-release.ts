import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { UpdateInfo } from 'electron-updater'
import { gt, lt } from 'semver'
import { parse } from 'yaml'
import { z } from 'zod'
import { PROTOCOL_VERSION } from '../../daemon/protocol/daemon-protocol-version'
import { stableVersion } from './policy'
import type { MacAssets } from './release'

export function macReleaseFiles(version: string, current: string) {
  if (!stableVersion.test(version) || !stableVersion.test(current) || !gt(version, current)) {
    throw new Error('Invalid Loupist update version')
  }
  const base = `https://github.com/loupistai/loupist/releases/download/v${version}/`
  const name = `Loupist-${version}-macOS-arm64.zip`
  return { version, name, manifest: `${base}latest-mac.yml`, zip: `${base}${name}` }
}

export function allowMacAssetRequest(raw: string, asset: string | null): boolean {
  if (
    !asset ||
    !/^https:\/\/github\.com\/loupistai\/loupist\/releases\/download\/v(\d+\.\d+\.\d+)\/(?:latest-mac\.yml|Loupist-\1-macOS-arm64\.zip)$/.test(
      asset
    )
  ) {
    return false
  }
  if (raw === asset) {
    return true
  }
  const url = URL.parse(raw)
  return (
    !!url &&
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.hostname === 'release-assets.githubusercontent.com' ||
      url.hostname === 'objects.githubusercontent.com')
  )
}

export function parseMacManifest(
  bytes: Uint8Array,
  files: ReturnType<typeof macReleaseFiles>,
  assets: MacAssets,
  darwin: string
): UpdateInfo {
  if (createHash('sha256').update(bytes).digest('hex') !== assets.manifestSha256) {
    throw new Error('Loupist manifest checksum mismatch')
  }
  const digest = z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/)
  const zip = z.strictObject({
    url: z.literal(files.name),
    size: z
      .int()
      .positive()
      .max(2 ** 31),
    sha512: digest
  })
  const manifest = z
    .strictObject({
      version: z.literal(files.version),
      releaseDate: z.iso.datetime(),
      minimumSystemVersion: z.string().regex(stableVersion),
      vendor: z.strictObject({ daemonProtocolVersion: z.int().min(PROTOCOL_VERSION) }),
      files: z.tuple([zip]),
      path: z.literal(files.name),
      sha512: digest
    })
    .parse(parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { maxAliasCount: 0 }))
  if (
    manifest.files[0].sha512 !== manifest.sha512 ||
    manifest.files[0].size !== assets.size ||
    !/^[0-9a-f]{64}$/.test(assets.sha256) ||
    lt(manifest.minimumSystemVersion, '22.5.0') ||
    lt(darwin, manifest.minimumSystemVersion)
  ) {
    throw new Error('Incompatible Loupist update')
  }
  return manifest
}

export async function verifyMacUpdateConfig(resources: string): Promise<void> {
  const config = await readFile(join(resources, 'app-update.yml'), 'utf8')
  z.strictObject({
    provider: z.literal('generic'),
    updaterCacheDirName: z.literal('loupist-updater'),
    url: z.literal('https://github.com/loupistai/loupist/releases/latest/download/'),
    useMultipleRangeRequest: z.literal(false)
  }).parse(parse(config, { maxAliasCount: 0 }))
}

function hasExpectedUid(uid: number): boolean {
  return process.platform === 'win32' || uid === process.getuid?.()
}

function hasPrivateDirMode(mode: number): boolean {
  return process.platform === 'win32' || (mode & 0o077) === 0
}

// electron-updater may empty its pending directory on a checksum failure.
export async function verifyMacCache(cache: string): Promise<void> {
  let cacheReal: string | undefined
  for (const dir of [cache, join(cache, 'pending')]) {
    try {
      const info = await lstat(dir)
      if (
        !info.isDirectory() ||
        !hasExpectedUid(info.uid) ||
        !hasPrivateDirMode(info.mode) ||
        (await readdir(dir, { withFileTypes: true })).some((entry) => entry.isSymbolicLink())
      ) {
        throw new Error('Unsafe Loupist update cache')
      }
      const resolved = await realpath(dir)
      if (dir === cache) {
        cacheReal = resolved
      } else if (cacheReal && resolved !== join(cacheReal, 'pending')) {
        throw new Error('Unsafe Loupist update cache')
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return
      }
      throw error
    }
  }
}

export async function ensurePrivateMacCacheDir(cache: string): Promise<void> {
  for (const dir of [cache, join(cache, 'pending')]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const info = await lstat(dir)
    if (!info.isDirectory() || !hasExpectedUid(info.uid)) {
      throw new Error('Unsafe Loupist update cache')
    }
    if (!hasPrivateDirMode(info.mode)) {
      await chmod(dir, 0o700)
    }
  }
  await verifyMacCache(cache)
}

export async function verifyMacZip(
  path: string,
  assets: MacAssets,
  expectedSha512: string
): Promise<void> {
  const openFlags =
    process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW
  const handle = await open(path, openFlags)
  try {
    const file = await handle.stat()
    if (!file.isFile() || !hasExpectedUid(file.uid) || file.size !== assets.size) {
      throw new Error('Incomplete Loupist update')
    }
    const sha256 = createHash('sha256')
    const sha512 = createHash('sha512')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let total = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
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
    }
    if (
      total !== assets.size ||
      sha256.digest('hex') !== assets.sha256 ||
      sha512.digest('base64') !== expectedSha512
    ) {
      throw new Error('Loupist update checksum mismatch')
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
