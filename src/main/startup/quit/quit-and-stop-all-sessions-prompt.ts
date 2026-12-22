import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { app } from 'electron'
import { mainProcessState as state } from '../main-process-state'
import { quitTeardownStartGate } from './quit-teardown-start-gate'
import { isNativeUpdateInstallUnderWay } from '../../updater/updater-service-slot'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { translateMain } from '../../i18n/main-i18n'

const CONFIRM_BUTTON_INDEX = 0
const CANCEL_BUTTON_INDEX = 1
const ACKNOWLEDGE_BUTTON_INDEX = 0

/** Asks before Quit Completely; resolves true only when the user confirms. */
export async function confirmQuitAndStopAllSessions(
  showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
): Promise<boolean> {
  const { response } = await showMessageBox({
    type: 'warning',
    buttons: [
      translateMain('quitAndStopAllSessions.confirm', 'Stop & Quit'),
      translateMain('quitAndStopAllSessions.cancel', 'Cancel')
    ],
    // Why Cancel by default: stopping running agents can't be undone, so Return/Escape must not confirm it.
    defaultId: CANCEL_BUTTON_INDEX,
    cancelId: CANCEL_BUTTON_INDEX,
    noLink: true,
    title: translateMain('quitAndStopAllSessions.title', 'Quit Completely'),
    message: translateMain(
      'loupist.quitAll.message',
      'Stop terminal sessions and background work, then quit Loupist?'
    ),
    detail: translateMain(
      'loupist.quitAll.detail',
      'This stops programs and automations managed by Loupist until the next launch. It also closes all terminal tabs and stops local terminal sessions, including agents. Unsaved terminal work is lost and closed tabs cannot be restored. Remote sessions and independent programs may keep running. Choose Quit to keep background work running.'
    )
  })
  return response === CONFIRM_BUTTON_INDEX
}

/** Explains that nothing was stopped because not every session can be listed; never confirms. */
export async function explainStopAllSessionsUnavailable(
  showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
): Promise<false> {
  await showMessageBox({
    type: 'info',
    buttons: [translateMain('quitAndStopAllSessions.ok', 'OK')],
    defaultId: ACKNOWLEDGE_BUTTON_INDEX,
    cancelId: ACKNOWLEDGE_BUTTON_INDEX,
    noLink: true,
    title: translateMain('quitAndStopAllSessions.title', 'Quit Completely'),
    message: translateMain(
      'loupist.quitAll.unavailableMessage',
      "Loupist can't stop every terminal session right now."
    ),
    detail: translateMain(
      'loupist.quitAll.unavailableDetail',
      'Nothing was stopped. Wait for your terminals to open and try again. If a terminal was opened in a newer version of Loupist, reopen that terminal first.'
    )
  })
  return false
}

export function quitIsolatedDesktopCompletely(): void {
  if (
    product.persistentTerminalDaemonEnabled ||
    state.isServeMode ||
    isNativeUpdateInstallUnderWay() ||
    quitTeardownStartGate.hasStarted()
  ) {
    return
  }
  state.stopBackgroundOnQuit = true
  app.quit()
}

export async function requestCompleteQuit(
  show: Parameters<typeof confirmQuitAndStopAllSessions>[0]
) {
  if (!product.persistentTerminalDaemonEnabled) {
    if (await confirmQuitAndStopAllSessions(show)) {
      quitIsolatedDesktopCompletely()
    }
    return false
  }
  const [daemon, hold] = await Promise.all([
    import('../../daemon/providers/lifecycle/daemon-provider-state'),
    import('../../daemon/providers/routing/daemon-newer-protocol-hold')
  ])
  if (!daemon.getDaemonProvider() || hold.isHoldingForNewerProtocolDaemon()) {
    await explainStopAllSessionsUnavailable(show)
    return false
  }
  return confirmQuitAndStopAllSessions(show)
}
