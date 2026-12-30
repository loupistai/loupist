import type { DownloadedUpdate } from '../mac-install/consent-staging'
import type {
  InterruptItem,
  LifecycleFailure,
  LoupistUpdateBlocker,
  LoupistUpdateState,
  UpdateProgress
} from '../../../shared/loupist/updates'
import type { MacAssets, Release, checkLatestRelease } from '../../loupist/updates/release'
import type { updatePreferences } from '../../loupist/updates/preferences'

export type ExpectedInstallArtifact = {
  version: string
  digest?: string
}

export type ReleaseSource = {
  check: typeof checkLatestRelease
  open: (version?: string) => Promise<void>
  openManualDownload?: (version?: string) => Promise<void>
  download?: (
    version: string,
    assets: MacAssets,
    onProgress: (progress: UpdateProgress) => void,
    options?: { signal?: AbortSignal }
  ) => Promise<DownloadedUpdate>
  loadCachedMacUpdate?: (
    current: string
  ) => Promise<{ release: Release; downloaded: DownloadedUpdate } | null>
  clearCachedMacUpdate?: () => Promise<void>
}

export type ReviewInterruptions = (items: InterruptItem[]) => Promise<boolean>

export type RestartDiagnostics = {
  onBlockers?: (blockers: readonly LoupistUpdateBlocker[] | undefined) => void
  onStage?: (info: {
    stage: 'preflight' | 'shipit' | 'stage' | 'checkpoint' | 'commit' | 'handoff'
    reason?: string
    errno?: string
    submitted?: boolean
    blockerKinds?: readonly LoupistUpdateBlocker['kind'][]
  }) => void
  installOnQuit?: boolean
}

export type ReleaseSessionOptions = {
  channel: LoupistUpdateState['channel']
  current: string
  initialStatus?: LoupistUpdateState['status']
  canInstall?: boolean
  storeProductId?: string
  preferences?: Awaited<ReturnType<typeof updatePreferences>>
  publish: (state: LoupistUpdateState) => void
  source: ReleaseSource | null
  store?: {
    check?: (signal: AbortSignal) => Promise<boolean>
    open: () => Promise<void>
  }
  reconcile?: () => Promise<'installed' | 'interrupted' | 'uncertain' | 'handoff' | undefined>
  failure?: LifecycleFailure
  trace: (code: LifecycleFailure | LoupistUpdateState['status']) => void
  restart?: (
    update: DownloadedUpdate,
    review: ReviewInterruptions,
    expected?: ExpectedInstallArtifact,
    diagnostics?: RestartDiagnostics
  ) => Promise<void>
}
