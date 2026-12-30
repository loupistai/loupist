import { join } from 'node:path'
import type { UpdateInfo } from 'electron-updater'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import { readFetchResponseBytesWithinLimit } from '../../../shared/network/fetch-response-body'
import {
  allowMacAssetRequest,
  macReleaseFiles,
  parseMacManifest,
  verifyMacCache,
  verifyMacUpdateConfig,
  verifyMacZip
} from './mac-release'
import {
  consentStaging,
  type DownloadedUpdate,
  type LocalSquirrelFeedHandle
} from '../../updater/mac-install/consent-staging'
import type { MacAssets } from './release'

export type VerifiedMacDownloadRecord = {
  version: string
  sha256: string
  sha512: string
  size: number
  manifestSha256: string
  dmgSha256?: string
  dmgSize?: number
}

type AssetPolicy = {
  allow: (url: string) => boolean
  expectedSize: () => number | undefined
}

type Transfer = {
  current: string
  darwin: string
  resources: string
  cache: string
  signal?: AbortSignal
  prepareShipIt?: () => Promise<void>
  onVerified?: (record: VerifiedMacDownloadRecord) => Promise<void>
  native: Parameters<typeof consentStaging>[0]
  session: (policy: AssetPolicy) => Pick<Electron.Session, 'fetch'>
  zip: (
    info: UpdateInfo,
    url: string,
    policy: AssetPolicy
  ) => Promise<{
    path: string
    install: () => void
    prepareFeed?: () => Promise<LocalSquirrelFeedHandle>
  }>
}

async function verifyArtifact<T>(verify: () => Promise<T>): Promise<T> {
  try {
    return await verify()
  } catch (cause) {
    throw new LifecycleError('artifact', cause)
  }
}

export async function verifiedDownload(
  version: string,
  assets: MacAssets,
  transfer: Transfer
): Promise<DownloadedUpdate> {
  const files = macReleaseFiles(version, transfer.current)
  let asset: string | null = files.manifest
  const policy: AssetPolicy = {
    allow: (url) => allowMacAssetRequest(url, asset),
    expectedSize: () => (asset === files.zip ? assets.size : undefined)
  }
  try {
    await verifyArtifact(() => verifyMacUpdateConfig(transfer.resources))
    const manifestSignal = transfer.signal
      ? AbortSignal.any([transfer.signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000)
    const session = transfer.session(policy)
    const response = await session.fetch(files.manifest, {
      credentials: 'omit',
      cache: 'no-store',
      signal: manifestSignal
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error('Loupist update manifest unavailable')
    }
    const bytes = await readFetchResponseBytesWithinLimit(response, 16 * 1024)
    const info = await verifyArtifact(async () =>
      parseMacManifest(bytes, files, assets, transfer.darwin)
    )
    const cache = transfer.cache
    await verifyArtifact(() => verifyMacCache(cache))
    await transfer.prepareShipIt?.().catch(() => undefined)
    const expectedPath = join(cache, 'pending', files.name)
    const expectedSha512 = info.files[0].sha512
    const verify = (): Promise<void> => verifyMacZip(expectedPath, assets, expectedSha512)
    asset = files.zip
    const { path, install, prepareFeed } = await transfer.zip(info, files.zip, policy)
    asset = null
    if (path !== expectedPath) {
      throw new LifecycleError('artifact')
    }
    await verifyArtifact(verify)
    await transfer.onVerified?.({
      version,
      sha256: assets.sha256,
      sha512: expectedSha512,
      size: assets.size,
      manifestSha256: assets.manifestSha256
    })
    return consentStaging(transfer.native, verify, install, {
      version,
      digest: assets.sha256,
      manifestSha256: assets.manifestSha256,
      prepareFeed
    })
  } finally {
    asset = null
  }
}
