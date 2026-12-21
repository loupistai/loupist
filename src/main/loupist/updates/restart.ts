import { app } from 'electron'
import { withTimeoutResult } from '../../../shared/concurrency/promise-timeout-fallback'
import { isInstalledBundleReplaced } from '../../startup/quit/installed-bundle-replacement'
import { isQuittingOrUpdating } from '../../startup/quit/installed-bundle-restart'
import { hasAutomaticInstallBlockingWork } from '../../updater/lifecycle/automatic-install-blocking-work'
import { getMacUpdateRunningInstances } from '../../updater/mac-install/macos-update-running-instances'
import { armUpdateInstallExitWatchdog } from '../../updater/update-install-exit-watchdog'
import { fullAppWindows, mainWindow } from '../../window/app-window-registry'
import {
  getWindowCloseInFlight,
  prepareRendererForUpdate
} from '../../window/renderer-relays/native-unload-coordinator'
import { programMode } from '../program-mode'
import { drainForRestart, restartBlocked } from './drain'
import { updateHandoff } from './handoff'
import { quitForMacInstall } from './mac-quit'
import type { MacRestart } from './mac-restart'
import { requireWritableMacBundle } from './policy'

export async function restartForMacUpdate(
  update: MacRestart,
  hooks: { hasWorkingAgents(): boolean; preserveState(): Promise<void> }
): Promise<void> {
  const contents = mainWindow()?.webContents
  if (!contents) {
    throw new Error('Missing Loupist desktop window')
  }
  const frame = contents.mainFrame
  const confirmReady = async (): Promise<void> => {
    if (
      (await getMacUpdateRunningInstances()).length ||
      (await isInstalledBundleReplaced()) ||
      isQuittingOrUpdating() ||
      hooks.hasWorkingAgents() ||
      restartBlocked('update') ||
      hasAutomaticInstallBlockingWork() ||
      fullAppWindows().length !== 1 ||
      mainWindow()?.webContents !== contents ||
      contents.isDestroyed() ||
      contents.isCrashed() ||
      contents.mainFrame !== frame ||
      getWindowCloseInFlight(contents)
    ) {
      throw new Error('Loupist cannot safely restart')
    }
  }
  await confirmReady()
  const handoff = updateHandoff(update.version)
  const cancel = await prepareRendererForUpdate(contents)
  if (!cancel) {
    throw new Error('Could not save the Loupist session')
  }
  let resume: (() => void) | undefined
  let submitted = false
  let programs: ReturnType<typeof programMode.prepareUpdate>
  try {
    resume = await drainForRestart(async () => {
      programs = programMode.prepareUpdate()
      await programs?.stop()
    })
    if (!(await withTimeoutResult(hooks.preserveState(), 30_000)).ok) {
      throw new Error('Could not save the Loupist session')
    }
    await confirmReady()
    // Squirrel can install on any later quit once staging submits the ShipIt job.
    await update.stage(
      async () => {
        await requireWritableMacBundle(app.getPath('exe'))
        await handoff('requested')
        await confirmReady()
      },
      () => {
        submitted = true
      }
    )
    await handoff('ready')
    await confirmReady()
    await quitForMacInstall(() => {
      if (restartBlocked('update')) {
        throw new Error('Loupist still has unfinished work.')
      }
      update.quitAndInstall()
    })
  } catch (error) {
    resume?.()
    cancel()
    void programs
      ?.resume()
      .catch(() => console.warn('[Loupist] Could not resume My code after update.'))
    if (submitted) {
      try {
        await handoff('uncertain')
      } catch {
        /* Advisory only. */
      }
      throw new Error('stage_uncertain', { cause: error })
    }
    throw error
  }
  // Only committed teardown may force exit. A veto must leave the desktop usable.
  armUpdateInstallExitWatchdog()
}
