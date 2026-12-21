import { ipcRenderer } from 'electron'
import type { WorkspaceApi, Notice } from '../../shared/loupist/bridge'
export const workspaceApi: WorkspaceApi = {
  reviewMcp: (id, workspace) => ipcRenderer.invoke('loupist:reviewMcp', id, workspace),
  botRules: (input) => ipcRenderer.invoke('loupist:botRules', input),
  lens: (input) => ipcRenderer.invoke('loupist:lens', input),
  programListings: (selector) => ipcRenderer.invoke('loupist:programListings', selector),
  automationBackground: (input) => ipcRenderer.invoke('loupist:automationBackground', input),
  programWorkspaces: () => ipcRenderer.invoke('loupist:programWorkspaces'),
  programs: (input) => ipcRenderer.invoke('loupist:programs', input),
  portfolio: (input) => ipcRenderer.invoke('loupist:portfolio', input),
  worldQuery: ({ mode, ...input }) =>
    ipcRenderer.invoke('loupist:knowledge', {
      ...input,
      action: 'world',
      ...(mode === 'search' ? { verb: 'search' } : { verb: 'graph', mode })
    }),
  knowledge: (input) => ipcRenderer.invoke('loupist:knowledge', input),
  worldQueue: (input) => ipcRenderer.invoke('loupist:worldQueue', input),
  onWorldQueueChanged(listener) {
    const notify = (_event: Electron.IpcRendererEvent, workspace: string) => listener(workspace)
    ipcRenderer.on('loupist:worldQueueChanged', notify)
    return () => ipcRenderer.off('loupist:worldQueueChanged', notify)
  },
  control: (input) => ipcRenderer.invoke('loupist:control', input),
  investmentGrants: (input) => ipcRenderer.invoke('loupist:investmentGrants', input),
  chatKnowledge: (input) => ipcRenderer.invoke('loupist:chatKnowledge', input),
  subscribe(listener) {
    const notify = (_event: Electron.IpcRendererEvent, notice: Notice) => listener(notice)
    ipcRenderer.on('loupist:changed', notify)
    return () => ipcRenderer.off('loupist:changed', notify)
  }
}
