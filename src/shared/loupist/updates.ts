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
  failure?: LifecycleFailure
  review?: { token: string; items: (InterruptItem & { id: string })[] }
}

export type LoupistUpdateCommand =
  | 'check'
  | 'enable'
  | 'disable'
  | 'view'
  | 'download'
  | 'restart'
  | 'dismiss'
  | 'confirm'
  | 'cancel'
  | 'copy'

export type LoupistUpdatesApi = {
  getState: () => Promise<LoupistUpdateState>
  command: (command: LoupistUpdateCommand, version?: string) => Promise<LoupistUpdateState>
  onRefused?: (callback: (code: LifecycleFailure) => void) => () => void
  onChanged: (callback: (state: LoupistUpdateState) => void) => () => void
}

export type InterruptCode =
  | 'agent'
  | 'automation'
  | 'scheduled'
  | 'daemon'
  | 'extraction'
  | 'approval'
  | 'settings'
  | 'chart'
export type InterruptItem = { code: InterruptCode; label: string }
export type SafetyCode =
  | 'order-review'
  | 'order-submit'
  | 'draft-commit'
  | 'mcp-review'
  | 'instance'
  | 'probe'
  | 'writable'
  | 'signature'
  | 'replaced'
  | 'artifact'
  | 'checkpoint'
export type LifecycleFailure =
  | SafetyCode
  | 'busy'
  | 'changed'
  | 'saving'
  | 'parking'
  | 'restore'
  | 'shipit'
  | 'handoff'
  | 'interrupted'
  | 'uncertain'
  | 'download'
  | 'check'
  | 'preferences'
  | 'unexpected'
