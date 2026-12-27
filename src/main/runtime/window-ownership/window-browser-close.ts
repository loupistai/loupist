import { clientPagesForWindowClose } from '../../browser/client-pages/lifecycle/browser-client-page-memory-registry'
import type { WindowOwnershipWindowPort } from './window-ownership-ports'

export type BrowserCloseGuard = (actual?: readonly string[]) => boolean

// Only a window losing its last claim is destroyed. Other sources keep their live guest until wake.
export async function prepareClosingBrowserWindows(
  windows: WindowOwnershipWindowPort,
  closing: readonly string[]
): Promise<BrowserCloseGuard> {
  const checks = new Map<string, { id: number; pages: Map<object, () => boolean> }>()
  const renderer = (key: string) => (windows.isLive(key) ? windows.getRendererId?.(key) : null)
  await Promise.all(
    closing.map(async (key) => {
      const id = renderer(key)
      if (id == null || checks.has(key)) {
        return
      }
      const pages = new Map<object, () => boolean>()
      checks.set(key, { id, pages })
      await Promise.all(
        clientPagesForWindowClose(id).map(async ({ page, prepareClose }) => {
          const current = await prepareClose().catch(() => () => false)
          pages.set(page, current)
        })
      )
    })
  )
  return (actual = closing) => {
    for (const key of actual) {
      const id = renderer(key)
      if (id == null) {
        continue
      }
      try {
        const snapshot = checks.get(key)
        const pages = snapshot?.id === id ? snapshot.pages : undefined
        if (clientPagesForWindowClose(id).every(({ page }) => pages?.get(page)?.() === true)) {
          continue
        }
      } catch {
        // A disposing guest cannot authorize a destructive move.
      }
      windows.sendMoveFailed(key, {
        workspaces: [],
        targetWindowKey: '',
        reason: 'close_transfer_failed'
      })
      return false
    }
    return true
  }
}
