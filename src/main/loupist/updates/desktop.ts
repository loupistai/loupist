import { app, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import { isFullTrustUIRendererMainFrame } from '../../ipc/ui'
import { mainWindow } from '../../window/app-window-registry'
import { sendToMainWindow } from '../../window/app-window-routing'
import { desktopUpdateChannel } from './policy'
import { updatePreferences } from './preferences'
import { LoupistUpdates } from './service'

type Hooks = {
  serve: boolean
  hasWorkingAgents: () => boolean
  preserveState: () => Promise<void>
}

// Require an unmodified published ZIP to pass ShipIt installation before enabling Mac restarts.
const signedUpgradeRehearsed = false
const unavailable: LoupistUpdateState = { channel: 'disabled', status: 'idle' }
let service: Promise<LoupistUpdates> | undefined

export function attachLoupistUpdates(hooks: Hooks): void {
  service ??= desktopUpdateChannel(app, hooks.serve).then(async (channel) => {
    const eligible = channel === 'mac' || channel === 'nsis'
    const updates = new LoupistUpdates({
      channel,
      current: app.getVersion(),
      preferences: eligible ? await updatePreferences(app.getPath('userData')) : undefined,
      publish: (state) => {
        sendToMainWindow('loupist-updates:changed', state)
      },
      open: (url) => shell.openExternal(url),
      install:
        channel === 'mac' && signedUpgradeRehearsed
          ? {
              captureApproval: () => {
                const contents = mainWindow()?.webContents
                const frame = contents?.mainFrame
                return () =>
                  !!contents &&
                  !contents.isDestroyed() &&
                  !contents.isCrashed() &&
                  contents.mainFrame === frame &&
                  mainWindow()?.webContents === contents
              },
              download: async (version, assets) => {
                const { downloadMacUpdate } = await import('./mac')
                return downloadMacUpdate(version, assets)
              },
              restart: async (update) => {
                const { restartForMacUpdate } = await import('./restart')
                await restartForMacUpdate(update, hooks)
              }
            }
          : undefined
    })
    if (eligible) {
      app.once('will-quit', () => updates.stop())
    }
    return updates
  })
}

function trusted(event: IpcMainInvokeEvent): boolean {
  return isFullTrustUIRendererMainFrame(event) && event.sender === mainWindow()?.webContents
}

export function registerLoupistUpdateHandlers(): void {
  ipcMain.handle('loupist-updates:state', async (event, ...args: unknown[]) => {
    if (!trusted(event) || args.length !== 0) {
      return unavailable
    }
    return (await service)?.snapshot() ?? unavailable
  })
  ipcMain.handle('loupist-updates:command', async (event, ...args: unknown[]) => {
    if (!trusted(event)) {
      return unavailable
    }
    const updates = await service
    return updates && trusted(event) ? updates.command(...args) : unavailable
  })
}
