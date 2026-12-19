export type LoupistUpdateState = {
  channel: 'disabled' | 'store' | 'nsis' | 'mac'
  status:
    | 'idle'
    | 'checking'
    | 'current'
    | 'available'
    | 'downloading'
    | 'ready'
    | 'restarting'
    | 'uncertain'
    | 'error'
  version?: string
  automatic?: boolean
  canInstall?: boolean
  dismissed?: boolean
  restartDeferred?: 'waiting' | 'review'
}

export type LoupistUpdateCommand =
  | 'check'
  | 'enable'
  | 'disable'
  | 'view'
  | 'download'
  | 'restart'
  | 'dismiss'

export type LoupistUpdatesApi = {
  getState: () => Promise<LoupistUpdateState>
  command: (command: LoupistUpdateCommand, version?: string) => Promise<LoupistUpdateState>
  onChanged: (callback: (state: LoupistUpdateState) => void) => () => void
}
