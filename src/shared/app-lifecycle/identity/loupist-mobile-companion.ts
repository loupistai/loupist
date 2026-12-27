import product from './loupist-product.json'

export const mobileCompanionEnabled = product.mobileCompanionEnabled
export const mobileUnavailable = `Mobile companion access is disabled in ${product.name}.`

// Desktop and web clients use the same socket transport and delegation protocol.
export function pairingScopeEnabled(scope: string | undefined): boolean {
  return scope === 'runtime' || (mobileCompanionEnabled && scope === 'mobile')
}

export function requirePairingScope(scope: string | undefined): void {
  if (!pairingScopeEnabled(scope)) {
    throw new Error(mobileUnavailable)
  }
}

// A paired host may run a different product that still accepts companion requests.
const phoneMethods = new Set([
  'desktop.openMobilePairing',
  'pairing.renewPhonePass',
  'pairing.provisionRelay',
  'artifacts.mobileAvailability',
  'artifacts.mobileList',
  'pairing.pairedDesktop.createMobileOffer',
  'pairing.pairedDesktop.listMobile',
  'pairing.pairedDesktop.revokeMobile',
  'pairing.delegatedMobileDevice.createOffer',
  'notifications.registerPush',
  'notifications.testPush',
  'notifications.unregisterPush',
  'botShare.provisionPhone',
  'botShare.revokePhone'
])

export function checkCompanionRequest(method: string, params?: unknown): void {
  if (mobileCompanionEnabled) {
    return
  }
  if (
    phoneMethods.has(method) ||
    method.startsWith('sharedBots.phone.') ||
    method.startsWith('mobileRelay.') ||
    method.startsWith('mobileWeb.')
  ) {
    throw new Error(mobileUnavailable)
  }
  if (!params || typeof params !== 'object') {
    return
  }
  if (method === 'pairing.createOffer' && 'scope' in params && params.scope === 'mobile') {
    throw new Error(mobileUnavailable)
  }
  if (
    method === 'pairing.delegatedMobileDevice.sync' &&
    'phones' in params &&
    Array.isArray(params.phones) &&
    params.phones.some((device) => device?.scope !== 'runtime')
  ) {
    throw new Error(mobileUnavailable)
  }
}
