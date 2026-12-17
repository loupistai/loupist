// @protected-copy scope=file
import { useState } from 'react'
import {
  getLoupistUpdateLabel,
  canCheckForLoupistUpdates,
  runLoupistUpdate,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SettingsRow, SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { matchesSettingsSearch } from '../search/settings-search'
import { getLoupistAutomaticChecks, getLoupistUpdateSearchEntries } from './loupist-update-search'

export function LoupistUpdateSettings({ query }: { query: string }): React.JSX.Element | null {
  const t = useTranslate()
  const state = useLoupistUpdateState()
  const { channel, status } = state
  const [saving, setSaving] = useState(false)
  if (
    channel === 'disabled' ||
    !matchesSettingsSearch(query, getLoupistUpdateSearchEntries(channel))
  ) {
    return null
  }
  const store = channel === 'store'
  const pending = status === 'ready'
  const { title, description } = getLoupistAutomaticChecks()
  function setAutomatic(enabled: boolean): void {
    setSaving(true)
    void runLoupistUpdate(enabled ? 'enable' : 'disable').finally(() => setSaving(false))
  }
  return (
    <SettingsGroup title={t('settings.general.about.title', 'Loupist Updates')}>
      {!store && (
        <SettingsSwitchRow
          label={title}
          description={<span className="break-keep">{description}</span>}
          checked={state.automatic ?? true}
          disabled={saving}
          onChange={setAutomatic}
        />
      )}
      <SettingsRow
        label={<span role="status">{getLoupistUpdateLabel(state, t)}</span>}
        control={
          store || (pending && !state.dismissed) ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={!canCheckForLoupistUpdates(state)}
              onClick={() => void runLoupistUpdate('check')}
            >
              {pending
                ? t('loupist.updates.show', 'Show update')
                : t('settings.about.action.checkForUpdates', 'Check for updates')}
            </Button>
          )
        }
      />
    </SettingsGroup>
  )
}
