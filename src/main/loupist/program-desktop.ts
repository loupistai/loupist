import { app, powerMonitor, type Event } from 'electron'
import { isMainWindowOpening } from '../startup/main-window/lazy-open-main-window'
import { mainProcessState as state } from '../startup/main-process-state'
import { isSystemSessionEnding } from '../crash-reporting/process-exits/expected-teardown-state'
import {
  isProcessQuitRequested,
  markProcessQuitRequested,
  quitProcess
} from '../startup/quit/process-quit-request'
import { isNativeUpdateInstallUnderWay, isQuittingForUpdate } from '../updater/updater-service-slot'
import { applyBackgroundActivationPolicy } from '../window/activation/foreground-activation-policy'
import { appWindows, mainWindow, onAppWindowsChanged } from '../window/app-window-registry'
import { markUserQuitWindowClose } from '../window/main-window/user-quit-window-close'
import { lifecycle, LifecycleError } from '../core-desktop/lifecycle-coordinator'
import { traceLifecycle } from '../updater/lifecycle/update-trace'
import { isArmedInstallInProgress, tryStartArmedInstallOnQuit } from './updates/desktop'
import { programMode } from './program-mode'
import { monitorIdle } from './write-barrier'

export function installProgramDesktopLifetime(): void {
  let detaching = false
  let systemShutdown = false
  let internalRetirement = false

  function quitInternally(): void {
    internalRetirement = true
    try {
      quitProcess()
    } finally {
      internalRetirement = false
    }
  }

  function detachWhenClosed() {
    if (!detaching || appWindows().length > 0 || state.isQuitting) {
      return
    }
    detaching = false
    applyBackgroundActivationPolicy({ serveWithoutDesktopWindow: true, warn: console.warn })
    void programMode.setBackground(true).catch(() => {
      // A desktop-only process that could not be stopped must not run unattended.
      if (programMode.isBackground()) {
        quitInternally()
      }
    })
  }

  const unsubscribe = onAppWindowsChanged(({ type }) => {
    if (type === 'unregistered') {
      detachWhenClosed()
    }
  })
  const onSystemShutdown = () => {
    systemShutdown = true
    markProcessQuitRequested()
  }
  if (process.platform === 'darwin') {
    powerMonitor.on('shutdown', onSystemShutdown)
  }
  function closeDesktop(event: Event) {
    const complete = state.stopBackgroundOnQuit
    state.stopBackgroundOnQuit = false
    if (event.defaultPrevented || state.isQuitting || isNativeUpdateInstallUnderWay()) {
      return
    }
    if (isSystemSessionEnding()) {
      return
    }
    if (lifecycle.installing || isArmedInstallInProgress()) {
      event.preventDefault()
      traceLifecycle('busy')
      mainWindow()?.webContents.send('loupist-updates:refused', 'busy')
      return
    }
    const isFullQuit = complete || isProcessQuitRequested() || !programMode.hasBackground()
    if (!lifecycle.sealed) {
      try {
        const intent = complete ? 'user-quit-completely' : 'user-quit'
        if (isFullQuit) {
          lifecycle.assertSafe(intent)
          if (
            !systemShutdown &&
            !internalRetirement &&
            appWindows().length > 0 &&
            tryStartArmedInstallOnQuit({ stopBackground: complete })
          ) {
            event.preventDefault()
            return
          }
          lifecycle.reserve(intent)
        } else {
          lifecycle.assertSafe(intent)
        }
      } catch (error) {
        event.preventDefault()
        const code = error instanceof LifecycleError ? error.code : 'unexpected'
        traceLifecycle(code)
        mainWindow()?.webContents.send('loupist-updates:refused', code)
        return
      }
    }
    if (complete || lifecycle.sealed) {
      return
    }
    if (
      event.defaultPrevented ||
      state.isQuitting ||
      isProcessQuitRequested() ||
      isSystemSessionEnding() ||
      isNativeUpdateInstallUnderWay() ||
      isQuittingForUpdate() ||
      !programMode.hasBackground()
    ) {
      return
    }
    event.preventDefault()
    traceLifecycle('background')
    detaching = true
    const main = mainWindow()
    for (const { window } of appWindows()) {
      if (window === main) {
        markUserQuitWindowClose(window)
      }
      window.close()
    }
    detachWhenClosed()
  }
  // A program or a schedule can finish or be disabled by the CLI with no window left.
  const stopIdle = monitorIdle(programMode.isBackground, () => {
    if (
      !programMode.isBackground() ||
      state.isQuitting ||
      state.desktopActivationGate?.getState() !== 'ready' ||
      isMainWindowOpening() ||
      appWindows().length ||
      isQuittingForUpdate() ||
      isNativeUpdateInstallUnderWay()
    ) {
      return
    }
    try {
      if (programMode.canRetire()) {
        quitInternally()
      }
    } catch {
      console.warn('[Loupist] Could not verify that background work has stopped.')
    }
  })
  app.prependListener('before-quit', closeDesktop)
  app.once('will-quit', () => {
    stopIdle()
    unsubscribe()
    app.off('before-quit', closeDesktop)
    if (process.platform === 'darwin') {
      powerMonitor.off('shutdown', onSystemShutdown)
    }
  })
}
