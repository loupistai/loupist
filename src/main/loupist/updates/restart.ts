import { drainForRestart, restartBlocked } from './drain'
import { updateHandoff } from './handoff'
import { isInstalledBundleReplaced } from '../../startup/quit/installed-bundle-replacement'
import { isQuittingOrUpdating } from '../../startup/quit/installed-bundle-restart'
import { hasAutomaticInstallBlockingWork } from '../../updater/lifecycle/automatic-install-blocking-work'
import {
  freezeWindowListForInstaller,
  resumeWindowListAfterInstallerAbort
} from '../../updater/lifecycle/updater-installer-session-release'
import { getMacUpdateRunningInstances } from '../../updater/mac-install/macos-update-running-instances'
import { setLoupistInstallInProgress } from '../../updater/updater-service-slot'
import { fullAppWindows, mainWindow } from '../../window/app-window-registry'
import type { MacRestart } from './mac-restart'
import {
  getWindowCloseInFlight,
  prepareRendererForUpdate
} from '../../window/renderer-relays/native-unload-coordinator'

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
      restartBlocked() ||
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
  const cancel = await prepareRendererForUpdate(contents)
  if (!cancel) {
    throw new Error('Could not save the Loupist session')
  }
  let resume: (() => void) | undefined
  let submitted = false
  const handoff = updateHandoff(update.version)
  try {
    resume = await drainForRestart()
    await hooks.preserveState()
    await confirmReady()
    // Squirrel can install on any later quit once staging submits the ShipIt job.
    await update.stage(
      async () => {
        await handoff('requested')
        await confirmReady()
      },
      () => {
        submitted = true
      }
    )
    await handoff('ready')
    await confirmReady()
    setLoupistInstallInProgress(true)
    freezeWindowListForInstaller()
    update.quitAndInstall()
  } catch (error) {
    setLoupistInstallInProgress(false)
    resumeWindowListAfterInstallerAbort()
    resume?.()
    cancel()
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
}
