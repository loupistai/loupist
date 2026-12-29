import { userInfo } from 'node:os'

declare const LOUPIST_MAC_LOCAL_BUILD: boolean
export const macLocalBuild =
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- Only the Finder bundle defines this flag.
  typeof LOUPIST_MAC_LOCAL_BUILD !== 'undefined' && LOUPIST_MAC_LOCAL_BUILD
export const macLocalQa =
  process.platform === 'darwin' && process.env.ORCA_BACKGROUND_LAUNCH === '1'

export const macLocalId = 'ai.loupist.desktop.local'
export const macLocalName = 'Loupist Local'

let loginHome: string | undefined

// OpenSSH and provider helpers may use the login account even when HOME is redirected.
export function hasIsolatedMacHome() {
  if (process.platform !== 'darwin' || process.env.HOME === undefined) {
    return false
  }
  loginHome ??= userInfo().homedir
  return !!loginHome && process.env.HOME !== loginHome
}

export function isIsolatedMacLaunch(): boolean {
  return (
    macLocalBuild ||
    process.env.ORCA_BACKGROUND_LAUNCH === '1' ||
    !!process.env.ORCA_E2E_USER_DATA_DIR ||
    !!process.env.LOUPIST_DEV_APP_DATA ||
    process.env.NODE_ENV === 'test' ||
    hasIsolatedMacHome()
  )
}

export function assertMacLocalQaBackgroundPolicy(applied: boolean): void {
  if (macLocalQa && !applied) {
    throw new Error('Loupist QA could not apply the background activation policy')
  }
}

export function shouldSkipDockBadgeForQa(): boolean {
  return macLocalQa
}

export function shouldSkipMenuBarIconForQa(): boolean {
  return macLocalQa
}

export function shouldSkipRetainedManagedHostCodexHooks(): boolean {
  return macLocalBuild
}
