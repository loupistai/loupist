import { app, autoUpdater, shell } from 'electron'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import type { ReleaseSource } from '../../updater/lifecycle/release-source'
import { macDmgUrl, releasePage, checkLatestRelease, windowsInstallerUrl } from './release'
import { requireWritableMacBundle, verifyMacBundleSignature } from './policy'
import {
  clearCachedDownloadReceipt,
  loadVerifiedCachedDownload,
  pruneSupersededCachedZips,
  saveCachedDownloadReceipt
} from './cached-download'

export class LoupistReleaseFeedAdapter implements ReleaseSource {
  readonly check = checkLatestRelease
  readonly open = (version?: string) => shell.openExternal(releasePage(version))
  readonly openManualDownload: (version?: string) => Promise<void>
  readonly download?: ReleaseSource['download']
  readonly loadCachedMacUpdate?: ReleaseSource['loadCachedMacUpdate']
  readonly clearCachedMacUpdate?: ReleaseSource['clearCachedMacUpdate']

  constructor(mac: boolean, userData?: string, canInstall = mac) {
    this.openManualDownload = (version?: string) =>
      shell.openExternal(mac ? macDmgUrl(version) : windowsInstallerUrl(version))
    if (mac && canInstall) {
      this.download = async (version, assets, onProgress, options) => {
        const { downloadMacUpdate, macUpdaterCacheDir } = await import('./mac')
        return downloadMacUpdate(version, assets, onProgress, {
          signal: options?.signal,
          onVerified: userData
            ? async (record) => {
                await saveCachedDownloadReceipt(userData, record)
                await pruneSupersededCachedZips(
                  macUpdaterCacheDir(),
                  `Loupist-${record.version}-macOS-arm64.zip`
                )
              }
            : undefined
        })
      }
      if (userData) {
        this.loadCachedMacUpdate = async (current) => {
          const { macUpdaterCacheDir } = await import('./mac')
          const { createMacDownloadedUpdate } = await import('./mac-squirrel-feed')
          const loaded = await loadVerifiedCachedDownload(userData, macUpdaterCacheDir(), current)
          if (!loaded?.release.mac) {
            return null
          }
          return {
            release: loaded.release,
            downloaded: createMacDownloadedUpdate({
              version: loaded.release.version,
              assets: loaded.release.mac,
              sha512: loaded.record.sha512,
              zipPath: loaded.zipPath,
              native: autoUpdater
            })
          }
        }
        this.clearCachedMacUpdate = () => clearCachedDownloadReceipt(userData)
      }
    }
  }

  async verifyHostFast() {
    try {
      await requireWritableMacBundle(app.getPath('exe'))
    } catch (cause) {
      throw new LifecycleError('writable', cause)
    }
  }

  async verifyHost() {
    await this.verifyHostFast()
    if (!(await verifyMacBundleSignature(app.getPath('exe')).catch(() => false))) {
      throw new LifecycleError('signature')
    }
  }
}
