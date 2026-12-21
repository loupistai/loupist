import type { DownloadedUpdate } from '../mac-install/consent-staging'
import type {
  InterruptItem,
  LifecycleFailure,
  LoupistUpdateState
} from '../../../shared/loupist/updates'
import type { UpdateStatus } from '../../../shared/updater/update-status-types'
import type { MacAssets, checkLatestRelease } from '../../loupist/updates/release'
import type { updatePreferences } from '../../loupist/updates/preferences'

export type ReleaseSource = {
  check: typeof checkLatestRelease
  open: (version: string) => Promise<void>
  download?: (version: string, assets: MacAssets) => Promise<DownloadedUpdate>
}

export type ReviewInterruptions = (items: InterruptItem[]) => Promise<boolean>

export function updateStatus({ status, version = '', failure }: LoupistUpdateState): UpdateStatus {
  switch (status) {
    case 'idle':
      return { state: 'idle' }
    case 'checking':
      return { state: 'checking' }
    case 'current':
      return { state: 'not-available' }
    case 'available':
      return { state: 'available', version, changelog: null }
    case 'downloading':
      return { state: 'downloading', percent: 0, version }
    case 'ready':
    case 'restarting':
      return { state: 'downloaded', version, installing: status === 'restarting' }
    case 'uncertain':
    case 'error':
      return {
        state: 'error',
        message: failure ?? 'unexpected',
        version,
        retryable: status !== 'uncertain'
      }
  }
}

export type ReleaseSessionOptions = {
  channel: LoupistUpdateState['channel']
  current: string
  preferences?: Awaited<ReturnType<typeof updatePreferences>>
  publish: (state: LoupistUpdateState) => void
  source: ReleaseSource
  failure?: LifecycleFailure
  trace: (code: LifecycleFailure | LoupistUpdateState['status']) => void
  restart?: (update: DownloadedUpdate, review: ReviewInterruptions) => Promise<void>
}
