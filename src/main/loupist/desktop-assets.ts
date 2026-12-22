import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import type { AssetReply, WatchTarget } from '../../shared/desktop-assets'
import { isFullTrustWindowSender } from '../window/app-window-registry'
import { isFullTrustUIRendererMainFrame } from '../ipc/ui'
import type { mainProcessState } from '../startup/main-process-state'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import { createAssetProfile } from './asset-session'
import { LiveQuotes } from './live-quotes'
import { bindWorkspaceAssets } from './watchlist-workspace'

type Session = NonNullable<ReturnType<ReturnType<typeof createAssetProfile>['connect']>>

type Lease = {
  close(): void
  session?: Session
  openingId: string
  owns(event: IpcMainInvokeEvent): boolean
  frame: Electron.WebFrameMain
}

function trusted({ sender, senderFrame }: IpcMainInvokeEvent) {
  return (
    !sender.isDestroyed() &&
    isFullTrustWindowSender(sender) &&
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
  const leases = new Map<number, Lease>()
  function eachSession(send: (session: Session, frame: Electron.WebFrameMain) => void) {
    for (const { session, frame } of leases.values()) {
      try {
        if (session?.current()) {
          send(session, frame)
        }
      } catch {
        // Navigation can detach a frame after the commit.
      }
    }
  }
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
    (change) =>
      eachSession((session, frame) => {
        if (session.scope === change.objectRef.id) {
          frame.send('assets:changed', change)
        }
      })
  )
  let stopped = false
  const pending = new Set<Promise<AssetReply | null>>()
  const quotes = new LiveQuotes(() =>
    eachSession((session, frame) => {
      const snapshot = session.quotes()
      if (snapshot) {
        frame.send('assets:quotes', { ...snapshot, grantId: session.grantId })
      }
    })
  )
  const controls = bindWorkspaceAssets(state, assets, quotes, () => stopped)
  const { profileCurrent, workspaceSession, unregister } = controls
  const openCommand = z.strictObject({
    action: z.literal('open'),
    target: z.strictObject({ workspace: z.string().min(1).max(4096) })
  })
  const open = async (event: IpcMainInvokeEvent, target: WatchTarget, openingId: string) => {
    const { sender, senderFrame } = event
    const id = sender.id
    leases.get(id)?.close()
    if (!senderFrame || !profileCurrent()) {
      return null
    }
    const cleanup: (() => void)[] = []
    const lease: Lease = {
      close,
      openingId,
      owns: (caller) =>
        caller.sender === sender && caller.senderFrame === senderFrame && trusted(caller),
      frame: senderFrame
    }
    leases.set(id, lease)
    function close() {
      if (leases.get(id) !== lease) {
        return
      }
      leases.delete(id)
      for (const stop of cleanup) {
        stop()
      }
      try {
        if (lease.session && trusted(event)) {
          senderFrame?.send('assets:revoked', lease.session.grantId, openingId)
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
    const attached = () => leases.get(id) === lease && trusted(event) && profileCurrent()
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
  ): Promise<AssetReply | null> => {
    try {
      if (!trusted(event) || stopped || typeof requestId !== 'string' || requestId.length !== 36) {
        return null
      }
      const parsed = openCommand.safeParse(input)
      const existing = leases.get(event.sender.id)
      const reply = parsed.success
        ? await open(event, parsed.data.target, requestId)
        : existing?.owns(event)
          ? await existing.session?.request(input, requestId)
          : null
      const lease = leases.get(event.sender.id)
      const session = lease?.session
      if (
        !reply ||
        !lease?.owns(event) ||
        !session ||
        reply.grantId !== session.grantId ||
        !session.current() ||
        !trusted(event)
      ) {
        return null
      }
      return reply
    } catch {
      return null
    }
  }

  ipcMain.handle('assets:release', (event, openingId: unknown) => {
    const connection = leases.get(event.sender.id)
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
    trusted,
    async close() {
      stopped = true
      quotes.clear()
      unregister()
      ipcMain.removeHandler('assets:request')
      ipcMain.removeHandler('assets:release')
      for (const lease of leases.values()) {
        lease.close()
      }
      await Promise.allSettled([...pending, assets.close()])
    }
  }
}
