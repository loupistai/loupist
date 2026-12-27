import { ipcMain } from 'electron'
import { isFullTrustUIRenderer } from './ui'
import { resolveBunAotTarget } from '../runtime/bun-aot-runtime-download'
import type { createBunAotIpcActions } from '../runtime/bun-aot-runtime-policy-sync'

export function registerBunAotActions(actions: ReturnType<typeof createBunAotIpcActions>): void {
  const handleTrusted = (channel: string, fn: () => unknown): void => {
    ipcMain.handle(channel, (event) => {
      if (!isFullTrustUIRenderer(event.sender)) {
        throw new Error('Unauthorized renderer')
      }
      return fn()
    })
  }
  handleTrusted('app:bunAotRuntime:getStatus', actions.getStatus)
  handleTrusted(
    'app:bunAotRuntime:install',
    resolveBunAotTarget() ? actions.install : actions.getStatus
  )
  handleTrusted(
    'app:bunAotRuntime:cancel',
    resolveBunAotTarget() ? actions.cancel : actions.getStatus
  )
  handleTrusted(
    'app:bunAotRuntime:remove',
    resolveBunAotTarget() ? actions.remove : actions.getStatus
  )
}
