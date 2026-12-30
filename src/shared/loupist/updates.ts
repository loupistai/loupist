import type { UpdateStatus } from '../updater/update-status-types'

export type LoupistUpdateMode = 'manual' | 'notify' | 'auto-download'

export type LoupistUpdateBlocker = {
  pid: number
  kind: 'window' | 'server' | 'browser' | 'unknown'
}

export type UpdateProgress = {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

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
  currentVersion?: string
  progress?: UpdateProgress
  automatic?: boolean
  mode?: LoupistUpdateMode
  installOnQuit?: boolean
  retryAfterAt?: number
  lastCheckFromCache?: boolean
  manualSha256?: string
  blockers?: readonly LoupistUpdateBlocker[]
  storeProductId?: string
  canCheck?: boolean
  canInstall?: boolean
  dismissed?: boolean
  failure?: LifecycleFailure
  review?: { token: string; version?: string; items: (InterruptItem & { id: string })[] }
}

export type LoupistUpdateCommand =
  | 'check'
  | 'enable'
  | 'disable'
  | 'set-mode'
  | 'view'
  | 'download'
  | 'download-manual'
  | 'cancel-download'
  | 'restart'
  | 'install-on-quit'
  | 'cancel-install-on-quit'
  | 'relaunch'
  | 'dismiss'
  | 'show'
  | 'open-store'
  | 'confirm'
  | 'cancel'
  | 'copy'

export type LoupistUpdatesApi = {
  getState: () => Promise<LoupistUpdateState>
  command: (command: LoupistUpdateCommand, arg?: string) => Promise<LoupistUpdateState>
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
  | 'terminal'
  | 'ssh'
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
  | 'store-check'
  | 'store-open'
  | 'preferences'
  | 'unexpected'

export function updateStatus({
  status,
  version = '',
  failure,
  progress,
  canInstall
}: LoupistUpdateState): UpdateStatus {
  if (failure) {
    return {
      state: 'error',
      message: failure,
      version,
      userInitiated: true,
      retryable: status !== 'uncertain'
    }
  }
  switch (status) {
    case 'idle':
      return { state: 'idle' }
    case 'checking':
      return { state: 'checking' }
    case 'current':
      return { state: 'not-available' }
    case 'available':
      return { state: 'available', version, changelog: null, externallyManaged: !canInstall }
    case 'downloading':
      return { state: 'downloading', percent: progress?.percent ?? 0, version }
    case 'ready':
    case 'restarting':
      return { state: 'downloaded', version, installing: status === 'restarting' }
    case 'uncertain':
    case 'error':
      return {
        state: 'error',
        message: 'unexpected',
        userInitiated: true,
        version,
        retryable: status !== 'uncertain'
      }
  }
}
