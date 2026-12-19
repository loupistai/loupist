import { isMainWindowOpening } from '../main-window/lazy-open-main-window'
import { programMode } from '../../loupist/program-mode'
import { installProgramDesktopLifetime } from '../../loupist/program-desktop'
import { quitProcess } from '../quit/process-quit-request'
import { app, ipcMain } from 'electron'
import {
  NO_SHARED_HOSTS,
  setSharedHosts
} from '../../../shared/remote-runtime/pairing/shared-host-keys'
import { PR_REFRESH_BACKEND_INCARNATION } from '../../../shared/github/pull-requests/refresh/pull-request-refresh-types'
import { getCanonicalUserDataPath } from '../../persistence/loading-store/user-data-path'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { publishHeadlessRuntimeGraph } from '../../runtime/session-graph/headless-runtime-graph'
import { OrcaRuntimeRpcServer } from '../../runtime/rpc/server/runtime-rpc'
import { mainProcessState as state } from '../main-process-state'
import { beginChatJournalStartup, chatJournalHostServing } from './chat-journal-startup'
import type { MainProcessRuntimeLaunchOptions } from './main-process-runtime-launch'

export async function launchIsolatedDesktop(
  runtime: OrcaRuntimeService,
  options: MainProcessRuntimeLaunchOptions
): Promise<void> {
  const runtimeRpc = new OrcaRuntimeRpcServer({
    runtime,
    userDataPath: getCanonicalUserDataPath(),
    enableWebSocket: false
  })
  state.core.runtimeRpc = runtimeRpc
  setSharedHosts(NO_SHARED_HOSTS)
  // Answer renderer startup queries without starting services absent from the local desktop.
  ipcMain.handle('ownership:get', () => ({ claims: [], ownerByWorkspace: {} }))
  ipcMain.handle('ownership:consumePendingBotOpen', () => null)
  ipcMain.handle('sharedBotHosts:list', () => ({ hosts: [], sharing: false }))
  ipcMain.handle(PR_REFRESH_BACKEND_INCARNATION, () => null)
  ipcMain.handle('mobile:consumePendingUnpairedDeviceAuthFailure', () => false)
  ipcMain.handle('mobile:consumePendingPairingNotifications', () => [])
  ipcMain.handle('star-nag:onboardingCompleted', () => undefined)
  // Only the authenticated profile socket is available to the local CLI.
  beginChatJournalStartup(runtime, false)
  app.on('activate', options.handleMacAppActivation)
  const restoreSchedules = programMode.isBackground() && programMode.hasBackgroundAutomations()
  if (restoreSchedules) {
    // Keep the desktop's local provider. No daemon, relay or remote client is required at login.
    const { prepareHeadlessPty } = await import('./prepare-headless-pty')
    await Promise.all([
      state.windowsShellPathHydration?.whenReady(),
      state.managedWslCliStartupBarrierReady
    ])
    await prepareHeadlessPty(runtime)
    await publishHeadlessRuntimeGraph(runtime)
  }
  await runtimeRpc.start()
  installProgramDesktopLifetime()
  const starting = programMode.start()
  if (programMode.isBackground()) {
    await starting
    // A duplicate launch that requested the desktop must not race initial restoration.
    state.desktopActivationGate?.markReady()
    if (programMode.canRetire() && !isMainWindowOpening()) {
      quitProcess()
      return
    }
    if (restoreSchedules) {
      state.core.automations?.start()
    }
  } else {
    await options.openMainWindow()
  }
  chatJournalHostServing()
}
