// @protected-copy scope=file
import type { LoupistUpdateState } from '../../../../../shared/loupist/updates'
import { translate } from '@/i18n/i18n'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import type { SettingsSearchEntry } from '../search/settings-search'
import { getGeneralUpdatesTitleSearchEntries } from '../general/general-search'
import { getCheckForUpdatesSearchEntry } from './updates-search'

export const getLoupistAutomaticChecks = createLocalizedCatalog(() => ({
  title: translate('loupist.updates.modeLabel', 'Update preference'),
  description: translate(
    'loupist.updates.frequency',
    'Check GitHub at launch and every 4 hours. Downloads are always manual.'
  ),
  keywords: [
    translate('loupist.updates.automatic', 'Automatic update checks'),
    translate('loupist.updates.modeManual', 'Manual'),
    translate('loupist.updates.modeNotify', 'Notify'),
    translate('loupist.updates.modeAutoDownload', 'Auto-download')
  ]
}))

export function getUpdateSearchChannel({ channel, failure, canCheck }: LoupistUpdateState) {
  if (channel === 'disabled' && failure) {
    return 'refused'
  }
  return channel === 'store' && canCheck === false ? 'managed' : channel
}

export type UpdateSearchChannel = ReturnType<typeof getUpdateSearchChannel>

export function getLoupistUpdateSearchEntries(channel: UpdateSearchChannel): SettingsSearchEntry[] {
  const entries: SettingsSearchEntry[] = [...getGeneralUpdatesTitleSearchEntries()]
  if (channel === 'disabled' || channel === 'refused') {
    return entries
  }
  if (channel !== 'managed') {
    entries.push({
      title: translate('settings.about.action.checkForUpdates', 'Check for updates'),
      keywords: getCheckForUpdatesSearchEntry().keywords
    })
  }
  entries.push(
    channel === 'store' || channel === 'managed'
      ? { title: translate('loupist.updates.store', 'Updates are managed by Microsoft Store.') }
      : getLoupistAutomaticChecks()
  )
  return entries
}
