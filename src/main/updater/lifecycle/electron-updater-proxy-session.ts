import { session, type AuthInfo, type Session } from 'electron'
import type { NetworkProxySettings } from '../../../shared/network/network-proxy'
import { getElectronProxyCredentialsForChallenge } from '../../network/electron-proxy-credentials'
import { installElectronProxyRequestGuard } from '../../network/electron-proxy-request-guard'
import {
  applyElectronProxySettings,
  getProxySessionApplicationReadiness
} from '../../network/proxy-settings'

// Must match electron-updater's NET_SESSION_NAME partition and options (out/electronHttpExecutor.js).
const ELECTRON_UPDATER_PARTITION = 'electron-updater'

let guardedSession: Session | null = null
let latestProxySettings: NetworkProxySettings | null = null
type PublicAssetPolicy = {
  allow(url: string): boolean
  expectedSize(): number | undefined
}
let publicAsset: PublicAssetPolicy | undefined

export function shouldAcceptPublicUpdateResponse(
  statusCode: number,
  responseHeaders: Record<string, string[]> | undefined,
  policy: PublicAssetPolicy
): boolean {
  const headers = new Map(
    Object.entries(responseHeaders ?? {}).map(([key, values]) => [
      key.toLowerCase(),
      values.join(',')
    ])
  )
  if ([301, 302, 303, 307, 308].includes(statusCode)) {
    return policy.allow(headers.get('location') ?? '')
  }
  if (statusCode !== 200) {
    return false
  }
  const size = policy.expectedSize()
  if (size === undefined) {
    return true
  }
  const contentLength = headers.get('content-length')
  if (contentLength !== undefined && contentLength.trim() !== String(size)) {
    return false
  }
  const contentEncoding = headers.get('content-encoding')?.trim().toLowerCase()
  return !contentEncoding || contentEncoding === 'identity'
}

export function preparePublicUpdateSession(
  settings: NetworkProxySettings | undefined,
  policy: PublicAssetPolicy
): Session {
  const updaterSession = prepareElectronUpdaterProxySession(
    settings ?? { httpProxyUrl: '', httpProxyBypassRules: '' }
  )
  if (!publicAsset) {
    updaterSession.webRequest.onBeforeSendHeaders(({ method, url }, callback) => {
      if (method !== 'GET' || !publicAsset?.allow(url)) {
        callback({ cancel: true })
        return
      }
      // Do not forward cookies, credentials or electron-updater's persistent x-user-staging-id.
      callback({ requestHeaders: { 'User-Agent': 'Loupist', Accept: 'application/octet-stream' } })
    })
    updaterSession.webRequest.onHeadersReceived(({ statusCode, responseHeaders }, callback) => {
      callback({
        cancel:
          !publicAsset ||
          !shouldAcceptPublicUpdateResponse(statusCode, responseHeaders, publicAsset)
      })
    })
  }
  publicAsset = policy
  return updaterSession
}

/** Install the guard and publish the first pending policy synchronously before electron-updater runs. */
export function prepareElectronUpdaterProxySession(
  fallbackSettings?: NetworkProxySettings
): Session {
  const settings = latestProxySettings ?? fallbackSettings
  if (!settings) {
    throw new Error('Updater proxy settings are not configured')
  }
  if (!guardedSession) {
    const updaterSession = session.fromPartition(ELECTRON_UPDATER_PARTITION, { cache: false })
    installElectronProxyRequestGuard(updaterSession, (url) => publicAsset?.allow(url) ?? true)
    guardedSession = updaterSession
  } else if (getProxySessionApplicationReadiness(guardedSession) !== false) {
    // Share a pending application and retry only once the previous attempt has failed.
    return guardedSession
  }
  void applyProxyToElectronUpdaterSession(settings)
  return guardedSession
}

/** electron-updater uses its own partition, so app proxy settings must be applied to it separately. */
export async function applyProxyToElectronUpdaterSession(
  settings: NetworkProxySettings
): Promise<void> {
  const { httpProxyUrl, httpProxyBypassRules } = settings
  latestProxySettings = { httpProxyUrl, httpProxyBypassRules }
  if (!guardedSession) {
    return
  }
  // The session queue serializes writes and the guard follows its newest tail, including failures.
  try {
    await applyElectronProxySettings(latestProxySettings, { proxySession: guardedSession })
  } catch {
    console.warn('[updater] failed to apply network proxy settings to updater session')
  }
}

export function handleElectronUpdaterProxyLogin(
  authInfo: AuthInfo,
  callback: (username: string, password: string) => void
): void {
  const cancel = (): void => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Electron's runtime login callback cancels auth when called with no args, though electron-updater types both params as strings.
    ;(callback as () => void)()
  }
  if (!guardedSession) {
    cancel()
    return
  }
  const credentials = getElectronProxyCredentialsForChallenge(guardedSession, authInfo)
  if (credentials) {
    callback(credentials.username, credentials.password)
    return
  }
  cancel()
}
