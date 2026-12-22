import type { ChartNotice } from '../../shared/chart'
import { ipcRenderer } from 'electron'
import type {
  AssetReply,
  DesktopAssets,
  WatchChange,
  QuoteSnapshot
} from '../../shared/desktop-assets'
import { createNonSecureContextUuid } from '../../shared/identifiers/non-secure-context-uuid'

type Connection = {
  openingId: string
  attempt?: string
  grantId?: string
  search?: string
}

let active: Connection | undefined

async function release(connection: Connection) {
  if (active === connection) {
    active = undefined
  }
  try {
    await ipcRenderer.invoke('assets:release', connection.openingId)
  } catch {
    // The handler may already be gone during shutdown.
  }
}

export const assetsApi: DesktopAssets = {
  chart: (request) => ipcRenderer.invoke('assets:chart', request),
  replyChartPlacement(requestId, result) {
    void ipcRenderer.invoke('assets:chartPlacement', requestId, result).catch(() => {})
  },
  onChartChanged(listener) {
    const receive = (_event: Electron.IpcRendererEvent, notice: ChartNotice) => listener(notice)
    ipcRenderer.on('assets:chartChanged', receive)
    return () => {
      ipcRenderer.removeListener('assets:chartChanged', receive)
    }
  },
  async request(command, attempt) {
    if (command.action === 'cancelOpen') {
      if (active?.attempt && active.attempt === command.attempt) {
        await release(active)
      }
      return null
    }
    const requestId = createNonSecureContextUuid()
    if (command.action === 'open') {
      if (active) {
        void release(active)
      }
      active = { openingId: requestId, attempt }
    } else if (!active?.grantId || command.grantId !== active.grantId) {
      return null
    }
    const connection = active
    if (command.action === 'close') {
      await release(connection)
      return null
    }
    if (command.action === 'search') {
      connection.search = requestId
    }
    const current = () =>
      active === connection && (command.action !== 'search' || connection.search === requestId)
    try {
      const reply: AssetReply | null = await ipcRenderer.invoke(
        'assets:request',
        command,
        requestId
      )
      if (!current()) {
        return null
      }
      if (reply) {
        if (command.action === 'open') {
          connection.grantId = reply.grantId
        }
        if (reply.grantId === connection.grantId) {
          return reply
        }
      }
    } catch {
      // A write might already have reached disk. Never replay the request.
    }
    if (current()) {
      void release(connection)
    }
    return null
  },
  onQuotes(listener) {
    const receive = (
      _event: Electron.IpcRendererEvent,
      update: QuoteSnapshot & { grantId: string }
    ) => {
      if (active?.grantId === update.grantId) {
        listener(update)
      }
    }
    ipcRenderer.on('assets:quotes', receive)
    return () => ipcRenderer.removeListener('assets:quotes', receive)
  },
  onChanged(listener) {
    const receive = (_event: Electron.IpcRendererEvent, change: WatchChange) => listener(change)
    ipcRenderer.on('assets:changed', receive)
    return () => {
      ipcRenderer.removeListener('assets:changed', receive)
    }
  },
  onRevoked(listener) {
    const receive = (_event: Electron.IpcRendererEvent, grantId: string, openingId: string) => {
      if (active?.openingId === openingId) {
        active = undefined
      }
      listener(grantId)
    }
    ipcRenderer.on('assets:revoked', receive)
    return () => {
      ipcRenderer.removeListener('assets:revoked', receive)
    }
  }
}
