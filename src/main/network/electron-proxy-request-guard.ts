import { blockedUpstream, offlineMacRequest } from './upstream-policy'
import type { Session } from 'electron'
import { getProxySessionApplicationReadiness } from './proxy-settings'

/** Hold requests until the session's newest proxy policy settles. */
export function installElectronProxyRequestGuard(
  proxySession: Session,
  allowRequest?: (url: string) => boolean
): void {
  proxySession.webRequest.onBeforeRequest((details, callback) => {
    if (blockedUpstream(details.url) || offlineMacRequest(details.url)) {
      callback({ cancel: true })
      return
    }
    const checkReadiness = (): void => {
      const readiness = getProxySessionApplicationReadiness(proxySession)
      if (typeof readiness === 'boolean') {
        callback(readiness && (allowRequest?.(details.url) ?? true) ? {} : { cancel: true })
      } else {
        // A proxy edit can queue between the wait settling and this continuation.
        void readiness.then(checkReadiness)
      }
    }
    checkReadiness()
  })
}
