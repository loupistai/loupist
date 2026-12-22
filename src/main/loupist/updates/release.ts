import { compare } from 'semver'
import { readFetchResponseJsonWithinLimit } from '../../../shared/network/fetch-response-body'
import { mainSessionFetch } from '../../network/main-session-fetch'
import { stableVersion } from './policy'

const latest = 'https://api.github.com/repos/loupistai/loupist/releases/latest'

export type MacAssets = { sha256: string; size: number; manifestSha256: string }
export type Release = { version: string; mac?: MacAssets }
export type ReleaseSnapshot = { release: Release | null; etag?: string }

function requireAsset(assets: unknown[], name: string) {
  const matching = assets.filter(
    (item) => item && typeof item === 'object' && 'name' in item && item.name === name
  )
  const asset: unknown = matching[0]
  if (
    matching.length !== 1 ||
    !asset ||
    typeof asset !== 'object' ||
    !('state' in asset) ||
    asset.state !== 'uploaded' ||
    !('size' in asset) ||
    typeof asset.size !== 'number' ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > 2 ** 31 ||
    !('digest' in asset) ||
    typeof asset.digest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
  ) {
    throw new Error('Incomplete Loupist release')
  }
  return { sha256: asset.digest.slice(7), size: asset.size }
}

export function parseRelease(
  value: unknown,
  current: string,
  channel: 'mac' | 'nsis'
): Release | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('draft' in value) ||
    value.draft !== false ||
    !('prerelease' in value) ||
    value.prerelease !== false ||
    !('immutable' in value) ||
    value.immutable !== true ||
    !('tag_name' in value) ||
    typeof value.tag_name !== 'string' ||
    !value.tag_name.startsWith('v') ||
    !stableVersion.test(value.tag_name.slice(1)) ||
    !stableVersion.test(current) ||
    !('assets' in value) ||
    !Array.isArray(value.assets)
  ) {
    throw new Error('Invalid Loupist release')
  }
  const version = value.tag_name.slice(1)
  if (compare(version, current) <= 0) {
    return null
  }
  requireAsset(value.assets, 'SHA256SUMS')
  requireAsset(value.assets, 'RELEASE-METADATA.json')
  if (channel === 'nsis') {
    requireAsset(value.assets, 'Loupist-Windows-x64-setup.exe')
    return { version }
  }
  requireAsset(value.assets, 'Loupist-macOS-arm64.dmg')
  const zip = requireAsset(value.assets, `Loupist-${version}-macOS-arm64.zip`)
  const manifest = requireAsset(value.assets, 'latest-mac.yml')
  return { version, mac: { ...zip, manifestSha256: manifest.sha256 } }
}

export async function checkLatestRelease(
  version: string,
  channel: 'mac' | 'nsis',
  deferUntil: (timestamp: number) => Promise<void>,
  signal: AbortSignal,
  previous?: ReleaseSnapshot
): Promise<ReleaseSnapshot> {
  const response = await mainSessionFetch(latest, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Loupist',
      ...(previous?.etag ? { 'If-None-Match': previous.etag } : {})
    }
  })
  const remaining = response.headers.get('x-ratelimit-remaining')
  if (remaining === '0' || response.status === 403 || response.status === 429) {
    const retry = Number(response.headers.get('retry-after')) * 1000
    const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000
    await deferUntil(
      Math.max(
        Date.now() + 60_000,
        Date.now() + (Number.isSafeInteger(retry) ? retry : 0),
        Number.isSafeInteger(reset) ? reset : 0
      )
    )
  }
  const wrongSource = response.redirected || (response.url && response.url !== latest)
  if (!wrongSource && response.status === 304 && previous?.etag) {
    return previous
  }
  if (response.status !== 200 || wrongSource) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Loupist release check failed')
  }
  const body = await readFetchResponseJsonWithinLimit<unknown>(response, 512 * 1024)
  const etag = response.headers.get('etag') ?? ''
  return {
    release: parseRelease(body, version, channel),
    etag: /^(?:W\/)?"[a-zA-Z0-9._-]{1,200}"$/.test(etag) ? etag : undefined
  }
}

export function releasePage(version: string) {
  return `https://github.com/loupistai/loupist/releases/tag/v${version}`
}
