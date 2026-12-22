import { userInfo } from 'node:os'

// Only the archive admission policy depends on the Finder bundle.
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
