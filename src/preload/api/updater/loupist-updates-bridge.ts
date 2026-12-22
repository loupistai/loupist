import { ipcRenderer } from 'electron'
import type {
  LifecycleFailure,
  LoupistUpdatesApi,
  LoupistUpdateState
} from '../../../shared/loupist/updates'
import { subscribeToIpc } from '../subscribe-to-ipc'

export const loupistUpdatesApi: LoupistUpdatesApi = {
  getState: () => ipcRenderer.invoke('loupist-updates:state'),
  command: (command, version) =>
    command === 'copy' || command === 'check' || command === 'enable' || command === 'disable'
      ? ipcRenderer.invoke('loupist-updates:command', command)
      : ipcRenderer.invoke('loupist-updates:command', command, version),
  onRefused: (callback) =>
    subscribeToIpc('loupist-updates:refused', (_event, code: LifecycleFailure) => callback(code)),
  onChanged: (callback) =>
    subscribeToIpc('loupist-updates:changed', (_event, state: LoupistUpdateState) =>
      callback(state)
    )
}
