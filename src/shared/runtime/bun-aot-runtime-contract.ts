import product from '../app-lifecycle/identity/loupist-product.json'

export type SupportedBunAotPlatform = 'darwin' | 'linux' | 'win32'
export type SupportedBunAotArch = 'arm64' | 'x64'

export function supportedBunAotTarget(
  platform: NodeJS.Platform,
  arch: string
): { platform: SupportedBunAotPlatform; arch: SupportedBunAotArch } | null {
  if (!product.orcaReleaseServicesEnabled || !product.hostedServicesEnabled) {
    return null
  }
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    return null
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    return null
  }
  return { platform, arch }
}

export type BunAotRuntimeInstallState =
  | 'not-installed'
  | 'downloading'
  | 'stalled'
  | 'verifying'
  | 'ready'
  | 'error'
  | 'unsupported'

export type BunAotRuntimeStatus = {
  state: BunAotRuntimeInstallState
  /** True when the current Orca session is actively dispatching helpers through the AOT runtime. */
  activeInSession: boolean
  supported: boolean
  downloadedBytes: number
  totalBytes: number | null
  error: string | null
  binaryPath: string | null
  stalledSeconds: number
}

export const BUN_AOT_RUNTIME_PROGRESS_CHANNEL = 'bun-aot-runtime:progress'
export const BUN_AOT_RUNTIME_ACTIVE_ARGUMENT = '--orca-bun-aot-runtime-active'

export function isSameBunAotRuntimeStatus(a: BunAotRuntimeStatus, b: BunAotRuntimeStatus): boolean {
  return (
    a.state === b.state &&
    a.activeInSession === b.activeInSession &&
    a.supported === b.supported &&
    a.downloadedBytes === b.downloadedBytes &&
    a.totalBytes === b.totalBytes &&
    a.error === b.error &&
    a.binaryPath === b.binaryPath &&
    a.stalledSeconds === b.stalledSeconds
  )
}
