import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
export const LOCAL_ACCOUNT_SETTINGS = [
  'codexManagedAccounts',
  'activeCodexManagedAccountId',
  'activeCodexManagedAccountIdsByRuntime',
  'claudeManagedAccounts',
  'activeClaudeManagedAccountId',
  'activeClaudeManagedAccountIdsByRuntime'
] as const satisfies readonly (keyof GlobalSettings)[]

export type AccountSettings = Partial<Pick<GlobalSettings, (typeof LOCAL_ACCOUNT_SETTINGS)[number]>>

export function localAccount(
  agent: string,
  settings: AccountSettings & Partial<Pick<GlobalSettings, 'agentCmdOverrides'>>
): 'sign-in-required' | 'unverified' {
  if (agent === 'codex') {
    const id = settings.activeCodexManagedAccountIdsByRuntime
      ? settings.activeCodexManagedAccountIdsByRuntime.host
      : settings.activeCodexManagedAccountId
    if (!id && settings.agentCmdOverrides?.codex?.trim()) {
      return 'unverified'
    }
    return settings.codexManagedAccounts?.some(
      (row) => row.id === id && row.managedHomeRuntime !== 'wsl' && row.signedOutAt === undefined
    )
      ? 'unverified'
      : 'sign-in-required'
  }
  if (agent === 'claude') {
    const id = settings.activeClaudeManagedAccountIdsByRuntime
      ? settings.activeClaudeManagedAccountIdsByRuntime.host
      : settings.activeClaudeManagedAccountId
    return settings.claudeManagedAccounts?.some(
      (row) => row.id === id && row.managedAuthRuntime !== 'wsl' && row.signedOutAt === undefined
    )
      ? 'unverified'
      : 'sign-in-required'
  }
  return 'unverified'
}
