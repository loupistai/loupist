import { homedir, release } from 'node:os'
import { join } from 'node:path'
import { app, autoUpdater } from 'electron'
import type { MacUpdater, ResolvedUpdateFileInfo, UpdateInfo } from 'electron-updater'
import type { ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider'
import { readFetchResponseBytesWithinLimit } from '../../../shared/network/fetch-response-body'
import { mainProcessState } from '../../startup/main-process-state'
import { preparePublicUpdateSession } from '../../updater/lifecycle/electron-updater-proxy-session'
import {
  allowMacAssetRequest,
  macReleaseFiles,
  parseMacManifest,
  verifyMacCache,
  verifyMacUpdateConfig,
  verifyMacZip
} from './mac-release'
import { macRestart, type MacRestart } from './mac-restart'
import type { MacAssets } from './release'

let updater: MacUpdater | undefined
let downloading = false
let nativeStarted = false
let generation = 0

async function downloadPinnedZip(manifest: UpdateInfo, zip: string) {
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
  try {
    const [path] = await updater.downloadUpdate(token)
    return { path, install: updater.quitAndInstall.bind(updater) }
  } finally {
    clearTimeout(deadline)
  }
}

export async function downloadMacUpdate(version: string, assets: MacAssets): Promise<MacRestart> {
  if (
    downloading ||
    nativeStarted ||
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    !app.isPackaged ||
    process.env.ORCA_BACKGROUND_LAUNCH === '1'
  ) {
    throw new Error('Loupist update unavailable')
  }
  const files = macReleaseFiles(version, app.getVersion())
  const attempt = ++generation
  downloading = true
  let asset: string | null = files.manifest
  try {
    await verifyMacUpdateConfig(process.resourcesPath)
    const session = preparePublicUpdateSession(mainProcessState.nativeSettings?.getSettings(), {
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
    const info = parseMacManifest(bytes, files, assets, release())
    const cache = join(homedir(), 'Library', 'Caches', 'loupist-updater')
    await verifyMacCache(cache)
    asset = files.zip
    const { path, install } = await downloadPinnedZip(info, files.zip)
    asset = null
    if (path !== join(cache, 'pending', files.name)) {
      throw new Error('Unexpected Loupist update path')
    }
    const verify = (): Promise<void> => verifyMacZip(path, assets, info.files[0].sha512)
    await verify()
    const restart = macRestart(autoUpdater, verify, install)
    return {
      version,
      ...restart,
      stage(beforeSubmit, onSubmit) {
        return restart.stage(beforeSubmit, () => {
          if (attempt !== generation || nativeStarted) {
            throw new Error('Loupist update superseded')
          }
          // Squirrel has one process-wide feed and its asynchronous events have no attempt ID.
          onSubmit?.()
          nativeStarted = true
        })
      }
    }
  } finally {
    asset = null
    downloading = false
  }
}
