import { app } from 'electron'
import { join } from 'node:path'
import { mkdir, access, constants } from 'node:fs/promises'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import { traceLifecycle } from '../../updater/lifecycle/update-trace'
import type { ReleaseSource } from '../../updater/lifecycle/release-source'
import { rehearsalEnabled } from './rehearsal-policy'

const REHEARSAL_DIGEST = '0'.repeat(64)

// Exercise the desktop to the native boundary. Unpackaged Electron must never submit to ShipIt.
export function rehearsalSource(): ReleaseSource & {
  verifyHost(): Promise<void>
  verifyHostFast(): Promise<void>
} {
  const bundle = join(app.getPath('home'), 'Applications', 'Loupist.app')
  const verifyHost = async () => {
    if (!(await rehearsalEnabled())) {
      throw new LifecycleError('signature')
    }
    await access(bundle, constants.W_OK).catch(() => {
      throw new LifecycleError('writable')
    })
  }
  return {
    verifyHost,
    verifyHostFast: verifyHost,
    check: async () => ({
      release: {
        version: '0.0.0',
        mac: { sha256: REHEARSAL_DIGEST, manifestSha256: REHEARSAL_DIGEST, size: 1 }
      }
    }),
    open: async () => {
      throw new LifecycleError('signature')
    },
    openManualDownload: async () => {
      throw new LifecycleError('signature')
    },
    download: async (version) => {
      await mkdir(bundle, { recursive: true })
      return {
        version,
        digest: REHEARSAL_DIGEST,
        manifestSha256: REHEARSAL_DIGEST,
        async stage(prepare, submit) {
          await verifyHost()
          await prepare?.()
          traceLifecycle('rehearsal')
          submit?.()
        },
        quitAndInstall: () => app.quit()
      }
    }
  }
}
