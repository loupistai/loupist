import { homedir, release } from 'node:os'
import { join } from 'node:path'
import { app, autoUpdater } from 'electron'
import { mainProcessState } from '../../startup/main-process-state'
import { preparePublicUpdateSession } from '../../updater/lifecycle/electron-updater-proxy-session'
import { prepareLoupistShipItStaging } from '../../updater/mac-install/shipit-leftover-recovery'
import type { DownloadedUpdate } from '../../updater/mac-install/consent-staging'
import type { UpdateProgress } from '../../../shared/loupist/updates'
import { ensurePrivateMacCacheDir } from './mac-release'
import { downloadVerifiedZip, startLocalSquirrelFeed } from './mac-squirrel-feed'
import type { MacAssets } from './release'
import { verifiedDownload, type VerifiedMacDownloadRecord } from './verified-download'

let downloading = false

export function macUpdaterCacheDir(): string {
  return join(homedir(), 'Library', 'Caches', 'loupist-updater')
}

export async function downloadMacUpdate(
  version: string,
  assets: MacAssets,
  onProgress: (progress: UpdateProgress) => void,
  options?: {
    signal?: AbortSignal
    onVerified?: (record: VerifiedMacDownloadRecord) => Promise<void>
  }
): Promise<DownloadedUpdate> {
  if (downloading || process.platform !== 'darwin' || process.arch !== 'arm64' || !app.isPackaged) {
    throw new Error('Loupist update unavailable')
  }
  downloading = true
  try {
    const cache = macUpdaterCacheDir()
    await ensurePrivateMacCacheDir(cache)
    return await verifiedDownload(version, assets, {
      current: app.getVersion(),
      darwin: release(),
      resources: process.resourcesPath,
      cache,
      native: autoUpdater,
      signal: options?.signal,
      prepareShipIt: async () => {
        await prepareLoupistShipItStaging({ registerOwner: false })
      },
      onVerified: options?.onVerified,
      session: (policy) =>
        preparePublicUpdateSession(mainProcessState.nativeSettings?.getSettings(), policy),
      reuse: async (path, verifiedAssets, expectedSha512) => ({
        prepareFeed: () =>
          startLocalSquirrelFeed(autoUpdater, path, verifiedAssets, expectedSha512),
        install: () => autoUpdater.quitAndInstall()
      }),
      zip: async (info, url, policy, expectedSha512) => {
        const destination = join(macUpdaterCacheDir(), 'pending', info.files[0].url)
        const session = preparePublicUpdateSession(
          mainProcessState.nativeSettings?.getSettings(),
          policy
        )
        const path = await downloadVerifiedZip({
          url,
          destination,
          expectedSize: assets.size,
          session,
          signal: options?.signal,
          onProgress
        })
        return {
          path,
          prepareFeed: () => startLocalSquirrelFeed(autoUpdater, path, assets, expectedSha512),
          install: () => autoUpdater.quitAndInstall()
        }
      }
    })
  } finally {
    downloading = false
  }
}
