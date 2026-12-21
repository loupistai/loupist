import type { WebContents } from 'electron'
import { focusedFullWindow, fullAppWindows, windowOfSender } from '../window/app-window-registry'
import { requireThat } from './contract'

export function reviewWindow(sender?: WebContents) {
  const entry = sender ? windowOfSender(sender) : focusedFullWindow()
  const visible = (window: Electron.BrowserWindow) =>
    !window.isDestroyed() && window.isVisible() && !window.isMinimized()
  if (entry?.trust === 'full' && visible(entry.window)) {
    return entry.window
  }
  return sender ? undefined : fullAppWindows().find((e) => visible(e.window))?.window
}

export function requireReviewWindow(sender: WebContents) {
  const window = reviewWindow(sender)
  requireThat(window, 'trusted_confirmation_required')
  return window
}
