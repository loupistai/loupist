import type { OrcaRuntimeRpcServer } from '../../runtime/rpc/server/runtime-rpc'
import { registerLazyMobileHandlers } from '../../ipc/register-lazy-mobile-handlers'
import { createRuntimeEnvironmentMobileRelayHosts } from '../../ipc/runtime-environments/mobile-relay/runtime-environment-mobile-relay-hosts'
import { getDesktopRelayStatus } from '../cloud-startup/main-process-relay-status'
import { mainProcessState as state } from '../main-process-state'
import { mainWindowWebContents } from '../../window/app-window-registry'
import { sendToAllFullWindows, sendToMainWindow } from '../../window/app-window-routing'

export function installMobileRpcHandlers(runtimeRpc: OrcaRuntimeRpcServer, serve: boolean) {
  runtimeRpc.setMobileDesktopRelayHosts(
    createRuntimeEnvironmentMobileRelayHosts(() => state.nativeSettings ?? state.store)
  )
  registerLazyMobileHandlers(runtimeRpc, {
    getRelayStatus: getDesktopRelayStatus,
    consumePendingUnpairedDeviceAuthFailure: (webContentsId) => {
      if (
        mainWindowWebContents()?.id !== webContentsId ||
        !state.core.pendingUnpairedDeviceAuthFailure
      ) {
        return false
      }
      state.core.pendingUnpairedDeviceAuthFailure = false
      return true
    },
    consumePendingPairingNotifications: (webContentsId) => {
      if (
        mainWindowWebContents()?.id !== webContentsId ||
        state.core.pendingDesktopPairingNotifications.length === 0
      ) {
        return []
      }
      return state.core.pendingDesktopPairingNotifications.splice(0)
    }
  })
  // Pairing and revocation complete in main with no renderer call, so push them to open lists.
  runtimeRpc.setOnPairedDevicesChanged(() => {
    sendToAllFullWindows('mobile:devicesChanged')
  })
  // Surface CLI-minted pairing offers and first-time device connections on desktop.
  if (!serve) {
    runtimeRpc.setOnDesktopPairingNotification((notification) => {
      const queue = state.core.pendingDesktopPairingNotifications
      const existingIndex = queue.findIndex((item) => item.deviceId === notification.deviceId)
      if (existingIndex !== -1) {
        queue.splice(existingIndex, 1)
      }
      queue.push(notification)
      if (queue.length > 8) {
        queue.splice(0, queue.length - 8)
      }
      sendToMainWindow('mobile:pairingNotification')
    })
  }
  // Repeated direct-auth failures need a re-pairing explanation rather than silent nonconnection.
  runtimeRpc.setOnUnpairedDeviceAuthFailure(() => {
    // Retain the one-shot across the runtime-start/renderer-mount race.
    state.core.pendingUnpairedDeviceAuthFailure = true
    sendToMainWindow('mobile:unpairedDeviceAuthFailure')
  })
}
