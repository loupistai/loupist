import { app, autoUpdater, BaseWindow, type Event } from 'electron'
import {
  QUIT_RENDERER_ACK_TIMEOUT_MS,
  WILL_QUIT_TEARDOWN_DEADLINE_MS
} from '../../../shared/app-lifecycle/shutdown/quit-teardown-deadline'
import { mainProcessState } from '../../startup/main-process-state'
import { abortMainProcessQuit } from '../../startup/quit/main-process-quit'
import { quitTeardownStartGate } from '../../startup/quit/quit-teardown-start-gate'
import {
  freezeWindowListForInstaller,
  resumeWindowListAfterInstallerAbort
} from '../../updater/lifecycle/updater-installer-session-release'
import { setLoupistInstallInProgress } from '../../updater/updater-service-slot'
import { quitAttemptCoordinator } from '../../window/quit-attempt-coordinator'

export async function quitForMacInstall(install: () => void): Promise<void> {
  const closed = Promise.withResolvers<void>()
  const outcome = Promise.withResolvers<Error | undefined>()
  let submitted = false
  let stopped = false
  const finish = (failure?: Error) => {
    stopped = true
    closed.resolve()
    outcome.resolve(failure)
  }
  const veto = () => finish(new Error('Loupist update quit canceled'))
  const beforeQuit = (event: Event) => {
    // A concurrent quit would clear the cancellable window attempt before the renderer replies.
    if (!submitted) {
      event.preventDefault()
      veto()
      return
    }
    queueMicrotask(() => {
      if (event.defaultPrevented) {
        veto()
      }
    })
  }
  const willQuit = () => finish()
  const allClosed = () => closed.resolve()
  let timer: NodeJS.Timeout | undefined
  let unregister: (() => void) | undefined
  try {
    const attempt = quitAttemptCoordinator.beginAttempt()
    unregister = quitAttemptCoordinator.registerParticipant({ onQuitAttemptAborted: veto })
    timer = setTimeout(veto, QUIT_RENDERER_ACK_TIMEOUT_MS + WILL_QUIT_TEARDOWN_DEADLINE_MS)
    autoUpdater.once('error', finish)
    app.prependListener('before-quit', beforeQuit)
    app.once('will-quit', willQuit)
    app.once('window-all-closed', allClosed)
    setLoupistInstallInProgress(true)
    freezeWindowListForInstaller()

    // Electron 45 permanently observes later closes if quitAndInstall sees a nonempty WindowList.
    // A window's own 'closed' event precedes its removal from that native list.
    const windows = BaseWindow.getAllWindows()
    if (!windows.length) {
      throw new Error('Missing Loupist desktop window')
    }
    for (const window of windows) {
      if (!stopped && !window.isDestroyed()) {
        window.close()
      }
    }
    await closed.promise
    if (!stopped) {
      if (!quitAttemptCoordinator.isAttemptActive(attempt) || BaseWindow.getAllWindows().length) {
        throw new Error('Loupist cannot safely restart')
      }
      submitted = true
      install()
    }
    const failure = await outcome.promise
    // The first will-quit intentionally prevents default while durable teardown runs.
    if (!quitTeardownStartGate.hasStarted()) {
      throw failure ?? new Error('Loupist update quit did not start teardown')
    }
  } catch (error) {
    if (quitTeardownStartGate.hasStarted()) {
      return
    }
    setLoupistInstallInProgress(false)
    resumeWindowListAfterInstallerAbort()
    if (mainProcessState.isQuitting) {
      abortMainProcessQuit()
    } else {
      quitAttemptCoordinator.abortAttempt()
    }
    throw error
  } finally {
    clearTimeout(timer)
    autoUpdater.removeListener('error', finish)
    app.removeListener('before-quit', beforeQuit)
    app.removeListener('will-quit', willQuit)
    app.removeListener('window-all-closed', allClosed)
    unregister?.()
  }
}
