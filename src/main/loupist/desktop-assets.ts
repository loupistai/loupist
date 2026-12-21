import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import type { AssetDelivery, WatchTarget } from '../../shared/desktop-assets'
import { mainWindowWebContents, isFullTrustWindowSender } from '../window/app-window-registry'
import { isFullTrustUIRendererMainFrame } from '../ipc/ui'
import type { mainProcessState } from '../startup/main-process-state'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import { createAssetDeliveries } from './asset-delivery'
import { createAssetProfile } from './asset-session'
import { LiveQuotes } from './live-quotes'
import { bindWorkspaceAssets } from './watchlist-workspace'

type Session = NonNullable<ReturnType<ReturnType<typeof createAssetProfile>['connect']>>

type Lease = {
  close(): void
  session?: Session
  openingId: string
  owns(event: IpcMainInvokeEvent): boolean
  deliveries: ReturnType<typeof createAssetDeliveries>
}

function trusted({ sender, senderFrame }: IpcMainInvokeEvent) {
  return (
    !sender.isDestroyed() &&
    mainWindowWebContents() === sender &&
    isFullTrustUIRendererMainFrame({ sender, senderFrame })
  )
}

export function registerDesktopAssets(state: typeof mainProcessState) {
  const { store, activeOrcaProfile: active, profileStateAdmission: admission } = state
  const { runtime, orcaAccount: account } = state.core
  if (!store || !active || !admission || !runtime || !account) {
    return
  }
  const { profileDirectory: directory } = active
  const assets = createAssetProfile(
    directory,
    () =>
      spawnWorkerThread(
        resolveWorkerThreadEntryPath(
          currentWorkerEntryLayout(__dirname),
          'asset-cache-worker-entry.js'
        ),
        { name: 'orca-asset-cache', workerData: { directory } }
      ),
    (change) => {
      if (connection?.session?.current() && connection.session.scope === change.objectRef.id) {
        try {
          mainWindowWebContents()?.send('assets:changed', change)
        } catch {
          // Navigation can detach the frame after the commit.
        }
      }
    }
  )
  let stopped = false
  let connection: Lease | undefined
  const pending = new Set<Promise<AssetDelivery | null>>()

  const quotes = new LiveQuotes(() => {
    try {
      const session = connection?.session
      const snapshot = session?.quotes()
      if (session && snapshot) {
        mainWindowWebContents()?.send('assets:quotes', {
          ...snapshot,
          grantId: session.grantId
        })
      }
    } catch {
      // Navigation can detach the frame after the commit.
    }
  })
  const controls = bindWorkspaceAssets(state, assets, quotes, () => stopped)
  const { profileCurrent, workspaceSession, unregister } = controls
  const openCommand = z.strictObject({
    action: z.literal('open'),
    target: z.strictObject({ workspace: z.string().min(1).max(4096) })
  })
  const open = async (event: IpcMainInvokeEvent, target: WatchTarget, openingId: string) => {
    connection?.close()
    const { sender, senderFrame } = event
    if (!senderFrame || !profileCurrent()) {
      return null
    }
    const cleanup: (() => void)[] = []
    const lease: Lease = {
      close,
      openingId,
      owns: (caller) =>
        caller.sender === sender && caller.senderFrame === senderFrame && trusted(caller),
      deliveries: createAssetDeliveries(
        () => connection === lease && lease.session?.current() === true
      )
    }
    connection = lease
    function close() {
      if (connection !== lease) {
        return
      }
      connection = undefined
      for (const stop of cleanup) {
        stop()
      }
      try {
        if (lease.session && trusted(event)) {
          senderFrame?.send('assets:revoked', lease.session.grantId)
        }
      } catch {
        // Navigation can detach the frame before notification.
      }
    }
    function navigation(details: { isMainFrame: boolean; isSameDocument: boolean }) {
      if (details.isMainFrame && !details.isSameDocument) {
        close()
      }
    }
    const attached = () => connection === lease && trusted(event) && profileCurrent()
    try {
      sender.on('did-start-navigation', navigation)
      sender.once('destroyed', close)
      sender.once('render-process-gone', close)
      cleanup.push(() => {
        sender.off('did-start-navigation', navigation)
        sender.off('destroyed', close)
        sender.off('render-process-gone', close)
      })
      cleanup.push(account.onSignOutStarted(close))
      const controller = new AbortController()
      cleanup.push(() => controller.abort())
      const session = await workspaceSession(
        `id:${target.workspace}`,
        attached,
        controller,
        close,
        true
      )
      if (!session) {
        return null
      }
      lease.session = session
      return await session.request({ action: 'read', grantId: session.grantId })
    } finally {
      if (!lease.session) {
        close()
      }
    }
  }

  const request = async (
    event: IpcMainInvokeEvent,
    input: unknown,
    requestId: unknown
  ): Promise<AssetDelivery | null> => {
    try {
      if (!trusted(event) || stopped || typeof requestId !== 'string' || requestId.length !== 36) {
        return null
      }
      const parsed = openCommand.safeParse(input)
      const reply =
        parsed.success && parsed.data.action === 'open'
          ? await open(event, parsed.data.target, requestId)
          : await connection?.session?.request(input, requestId)
      const lease = connection
      const session = lease?.session
      if (
        !reply ||
        !lease ||
        !session ||
        reply.grantId !== session.grantId ||
        !session.current() ||
        !trusted(event)
      ) {
        return null
      }
      const search =
        typeof input === 'object' &&
        input !== null &&
        'action' in input &&
        input.action === 'search'
      return lease.deliveries.issue(requestId, reply, search)
    } catch {
      return null
    }
  }

  ipcMain.handle(
    'assets:verifyDelivery',
    (event, requestId: unknown, deliveryId: unknown, grantId: unknown) => {
      const lease = connection
      if (!lease?.session || lease.session.grantId !== grantId || !lease.owns(event)) {
        return null
      }
      return lease.deliveries.verify(requestId, deliveryId)
    }
  )
  ipcMain.handle('assets:release', (event, openingId: unknown) => {
    if (connection && connection.openingId === openingId && connection.owns(event)) {
      connection.close()
    }
  })
  ipcMain.handle('assets:request', (event, input: unknown, requestId: unknown) => {
    if (pending.size >= 16) {
      return null
    }
    const task = request(event, input, requestId)
    pending.add(task)
    void task.finally(() => pending.delete(task))
    return task
  })
  return {
    quotes,
    current: profileCurrent,
    trusted: ({ sender, senderFrame }: IpcMainInvokeEvent) =>
      isFullTrustWindowSender(sender) && isFullTrustUIRendererMainFrame({ sender, senderFrame }),
    async close() {
      stopped = true
      quotes.clear()
      unregister()
      ipcMain.removeHandler('assets:request')
      ipcMain.removeHandler('assets:verifyDelivery')
      ipcMain.removeHandler('assets:release')
      connection?.close()
      await Promise.allSettled([...pending, assets.close()])
    }
  }
}
