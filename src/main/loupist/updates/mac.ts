import { homedir, release } from 'node:os'
import { join } from 'node:path'
import { app, autoUpdater } from 'electron'
import type { MacUpdater, ResolvedUpdateFileInfo, UpdateInfo } from 'electron-updater'
import type { ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider'
import { mainProcessState } from '../../startup/main-process-state'
import { preparePublicUpdateSession } from '../../updater/lifecycle/electron-updater-proxy-session'
import type { DownloadedUpdate } from '../../updater/mac-install/consent-staging'
import type { UpdateProgress } from '../../../shared/loupist/updates'
import type { MacAssets } from './release'
import { verifiedDownload } from './verified-download'

let updater: MacUpdater | undefined
let downloading = false

async function downloadPinnedZip(
  manifest: UpdateInfo,
  zip: string,
  onProgress: (progress: UpdateProgress) => void
) {
  const { MacUpdater, Provider } = await import('electron-updater')
  if (!updater) {
    updater = new MacUpdater()
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.allowPrerelease = false
    updater.allowDowngrade = false
    updater.disableDifferentialDownload = true
    updater.logger = null
  }

  // Hand the downloader the exact verified manifest without fetching or parsing it a second time.
  class PinnedRelease extends Provider<UpdateInfo> {
    constructor(_options: unknown, _updater: unknown, runtime: ProviderRuntimeOptions) {
      super({ ...runtime, isUseMultipleRangeRequest: false })
    }
    async getLatestVersion(): Promise<UpdateInfo> {
      return manifest
    }
    resolveFiles(): ResolvedUpdateFileInfo[] {
      return [{ url: new URL(zip), info: manifest.files[0] }]
    }
  }
  updater.setFeedURL({ provider: 'custom', updateProvider: PinnedRelease })
  const check = await updater.checkForUpdates()
  if (!check?.isUpdateAvailable || check.updateInfo !== manifest || !check.cancellationToken) {
    throw new Error('Loupist update unavailable')
  }
  const token = check.cancellationToken
  const deadline = setTimeout(() => token.cancel(), 30 * 60_000)
  updater.on('download-progress', onProgress)
  try {
    const [path] = await updater.downloadUpdate(token)
    return { path, install: updater.quitAndInstall.bind(updater) }
  } finally {
    updater.removeListener('download-progress', onProgress)
    clearTimeout(deadline)
  }
}

export async function downloadMacUpdate(
  version: string,
  assets: MacAssets,
  onProgress: (progress: UpdateProgress) => void
): Promise<DownloadedUpdate> {
  if (downloading || process.platform !== 'darwin' || process.arch !== 'arm64' || !app.isPackaged) {
    throw new Error('Loupist update unavailable')
  }
  downloading = true
  try {
    return await verifiedDownload(version, assets, {
      current: app.getVersion(),
      darwin: release(),
      resources: process.resourcesPath,
      cache: join(homedir(), 'Library', 'Caches', 'loupist-updater'),
      native: autoUpdater,
      zip: (info, url) => downloadPinnedZip(info, url, onProgress),
      session: (policy) =>
        preparePublicUpdateSession(mainProcessState.nativeSettings?.getSettings(), policy)
    })
  } finally {
    downloading = false
  }
}
