import { app, autoUpdater, type Event } from 'electron'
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

// Electron can close the last window before it emits either before-quit or a relaunch error.
export async function quitForMacInstall(install: () => void): Promise<void> {
  const outcome = Promise.withResolvers<Error | undefined>()
  const attempt = quitAttemptCoordinator.beginAttempt()
  const veto = () => outcome.resolve(new Error('Loupist update quit canceled'))
  const unregister = quitAttemptCoordinator.registerParticipant({
    onQuitAttemptAborted: (id) => {
      if (id === attempt) {
        veto()
      }
    }
  })
  const beforeQuit = (event: Event) => {
    queueMicrotask(() => {
      if (event.defaultPrevented) {
        veto()
      }
    })
  }
  const willQuit = () => outcome.resolve(undefined)
  const timer = setTimeout(veto, QUIT_RENDERER_ACK_TIMEOUT_MS + WILL_QUIT_TEARDOWN_DEADLINE_MS)
  autoUpdater.once('error', outcome.resolve)
  app.once('before-quit', beforeQuit)
  app.once('will-quit', willQuit)
  setLoupistInstallInProgress(true)
  try {
    freezeWindowListForInstaller()
    install()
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
    } else if (quitAttemptCoordinator.isAttemptActive(attempt)) {
      quitAttemptCoordinator.abortAttempt()
    }
    throw error
  } finally {
    clearTimeout(timer)
    autoUpdater.removeListener('error', outcome.resolve)
    app.removeListener('before-quit', beforeQuit)
    app.removeListener('will-quit', willQuit)
    unregister()
  }
}
