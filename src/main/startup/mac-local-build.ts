// Both Electron targets use profile-local services. The Finder bundle also verifies its archive.
declare const LOUPIST_DESKTOP_TARGET: 'standard' | 'mac-local'
// oxlint-disable-next-line unicorn/no-typeof-undefined -- Only Electron bundles define this constant.
export const isolatedDesktop = typeof LOUPIST_DESKTOP_TARGET !== 'undefined'
export const macLocalBuild = isolatedDesktop && LOUPIST_DESKTOP_TARGET === 'mac-local'
// Suppress desktop activation and access to personal host state, never product services.
export const macLocalQa =
  isolatedDesktop && process.platform === 'darwin' && process.env.ORCA_BACKGROUND_LAUNCH === '1'

export const macLocalId = 'ai.loupist.desktop.local'
export const macLocalName = 'Loupist Local'
