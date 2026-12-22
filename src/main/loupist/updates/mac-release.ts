import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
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

// electron-updater may empty its pending directory on a checksum failure.
export async function verifyMacCache(cache: string): Promise<void> {
  for (const dir of [cache, join(cache, 'pending')]) {
    try {
      if (
        !(await lstat(dir)).isDirectory() ||
        (await readdir(dir, { withFileTypes: true })).some((entry) => entry.isSymbolicLink())
      ) {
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

export async function verifyMacZip(
  path: string,
  assets: MacAssets,
  expectedSha512: string
): Promise<void> {
  const file = await lstat(path)
  if (!file.isFile() || file.size !== assets.size) {
    throw new Error('Incomplete Loupist update')
  }
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  for await (const chunk of createReadStream(path)) {
    sha256.update(chunk)
    sha512.update(chunk)
  }
  if (sha256.digest('hex') !== assets.sha256 || sha512.digest('base64') !== expectedSha512) {
    throw new Error('Loupist update checksum mismatch')
  }
}
