import type { DownloadedUpdate } from '../mac-install/consent-staging'
import type {
  InterruptItem,
  LifecycleFailure,
  LoupistUpdateState,
  UpdateProgress
} from '../../../shared/loupist/updates'
import type { MacAssets, checkLatestRelease } from '../../loupist/updates/release'
import type { updatePreferences } from '../../loupist/updates/preferences'

export type ExpectedInstallArtifact = {
  version: string
  digest?: string
}

export type ReleaseSource = {
  check: typeof checkLatestRelease
  open: (version: string) => Promise<void>
  download?: (
    version: string,
    assets: MacAssets,
    onProgress: (progress: UpdateProgress) => void
  ) => Promise<DownloadedUpdate>
}

export type ReviewInterruptions = (items: InterruptItem[]) => Promise<boolean>

export type ReleaseSessionOptions = {
  channel: LoupistUpdateState['channel']
  current: string
  initialStatus?: LoupistUpdateState['status']
  preferences?: Awaited<ReturnType<typeof updatePreferences>>
  publish: (state: LoupistUpdateState) => void
  source: ReleaseSource | null
  store?: {
    check: (signal: AbortSignal) => Promise<boolean>
    open: () => Promise<void>
  }
  failure?: LifecycleFailure
  trace: (code: LifecycleFailure | LoupistUpdateState['status']) => void
  restart?: (
    update: DownloadedUpdate,
    review: ReviewInterruptions,
    expected?: ExpectedInstallArtifact
  ) => Promise<void>
}
