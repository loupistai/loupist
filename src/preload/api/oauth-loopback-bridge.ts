import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import { ipcRenderer } from 'electron'
import type { OauthLoopbackApi } from '../../shared/oauth-loopback-ipc'

export const oauthLoopbackApi = {
  open: (args) =>
    !product.hostedServicesEnabled && args.mode === 'connector'
      ? Promise.resolve(null)
      : ipcRenderer.invoke('oauthLoopback:open', args),
  arm: (args) => ipcRenderer.invoke('oauthLoopback:arm', args),
  wait: (args) => ipcRenderer.invoke('oauthLoopback:wait', args),
  finish: (args) => ipcRenderer.invoke('oauthLoopback:finish', args),
  cancel: (args) => ipcRenderer.invoke('oauthLoopback:cancel', args)
} satisfies OauthLoopbackApi
