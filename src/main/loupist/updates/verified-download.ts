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
import { consentStaging, type DownloadedUpdate } from '../../updater/mac-install/consent-staging'
import type { MacAssets } from './release'

type Transfer = {
  current: string
  darwin: string
  resources: string
  cache: string
  native: Parameters<typeof consentStaging>[0]
  session: (policy: {
    allow: (url: string) => boolean
    expectedSize: () => number | undefined
  }) => Pick<Electron.Session, 'fetch'>
  zip: (info: UpdateInfo, url: string) => Promise<{ path: string; install: () => void }>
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
  try {
    await verifyArtifact(() => verifyMacUpdateConfig(transfer.resources))
    const session = transfer.session({
      allow: (url) => allowMacAssetRequest(url, asset),
      expectedSize: () => (asset === files.zip ? assets.size : undefined)
    })
    const response = await session.fetch(files.manifest, {
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000)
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
    asset = files.zip
    const { path, install } = await transfer.zip(info, files.zip)
    asset = null
    if (path !== join(cache, 'pending', files.name)) {
      throw new LifecycleError('artifact')
    }
    const verify = (): Promise<void> => verifyMacZip(path, assets, info.files[0].sha512)
    await verifyArtifact(verify)
    return { version, ...consentStaging(transfer.native, verify, install) }
  } finally {
    asset = null
  }
}
