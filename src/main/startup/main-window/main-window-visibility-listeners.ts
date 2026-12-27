import { app, type BrowserWindow } from 'electron'
import {
  notifyMainWindowBecameVisible,
  notifyMainWindowFocused,
  notifyMainWindowHidden
} from '../../window/visibility/main-window-visibility'
import { clearTrayAttentionOnFocus, setTrayAttention } from '../../tray/system-tray'
import {
  resumeSyntheticTitleSpinnerTimer,
  stopSyntheticTitleSpinnerTimer
} from './synthetic-title-runtime'
import { trackBrowserExtensionMainWindowIfLoaded } from '../../browser/extensions/browser-extension-runtime-hooks'
import { isResourceWindowVisible } from '../../window/visibility/resource-view-admission'

export function installMainWindowVisibilityListeners(window: BrowserWindow): void {
  const publishResourceVisibility = (): void => {
    if (!window.isDestroyed()) {
      window.webContents.send('memory:resourceWindowVisibility', isResourceWindowVisible(window))
    }
  }
  window.on('show', publishResourceVisibility)
  window.on('restore', publishResourceVisibility)
  window.on('hide', publishResourceVisibility)
  window.on('minimize', publishResourceVisibility)
  trackBrowserExtensionMainWindowIfLoaded(window)
  window.on('show', resumeSyntheticTitleSpinnerTimer)
  window.on('restore', resumeSyntheticTitleSpinnerTimer)
  window.on('hide', stopSyntheticTitleSpinnerTimer)
  window.on('minimize', stopSyntheticTitleSpinnerTimer)
  window.on('show', notifyMainWindowBecameVisible)
  window.on('restore', notifyMainWindowBecameVisible)
  window.on('focus', notifyMainWindowFocused)
  window.on('hide', notifyMainWindowHidden)
  window.on('minimize', notifyMainWindowHidden)
  window.on('show', () => setTrayAttention(false))
  window.on('restore', () => setTrayAttention(false))
  app.off('browser-window-focus', clearTrayAttentionOnFocus)
  app.on('browser-window-focus', clearTrayAttentionOnFocus)
}
