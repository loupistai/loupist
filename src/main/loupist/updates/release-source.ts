import { app, shell } from 'electron'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import type { ReleaseSource } from '../../updater/lifecycle/release-source'
import { releasePage, checkLatestRelease, type MacAssets } from './release'
import { requireWritableMacBundle, verifyMacHost } from './policy'

export class LoupistReleaseFeedAdapter implements ReleaseSource {
  readonly check = checkLatestRelease
  readonly open = (version: string) => shell.openExternal(releasePage(version))
  readonly download?: ReleaseSource['download']
  constructor(mac: boolean) {
    if (mac) {
      this.download = async (version: string, assets: MacAssets) => {
        const { downloadMacUpdate } = await import('./mac')
        return downloadMacUpdate(version, assets)
      }
    }
  }
  async verifyHost() {
    const exe = app.getPath('exe')
    try {
      await requireWritableMacBundle(exe)
    } catch (cause) {
      throw new LifecycleError('writable', cause)
    }
    if (!(await verifyMacHost(exe).catch(() => false))) {
      throw new LifecycleError('signature')
    }
  }
}
