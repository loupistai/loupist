// @protected-copy scope=file
import { updateAction, updateHint } from '@/app-shell/updates/release-actions'
import { updateStatus } from '../../../../../shared/loupist/updates'
import { formatBytes } from '../../../../../shared/text/format-bytes'
import { UpdateProgressBar } from '@/components/maintenance/update-card/UpdateProgressBar'
import { SecuritySurface } from '@/components/ui/security-surface'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { getBuiltInAppIconUrl } from '../appearance/app-icon-urls'
import { UpdateStatusRowLayout } from './UpdateStatusRowLayout'
import { useState } from 'react'
import {
  getLoupistUpdateLabel,
  useLocalCliUpdateBusy,
  canCheckForLoupistUpdates,
  runLoupistUpdate,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { matchesSettingsSearch } from '../search/settings-search'
import {
  getLoupistAutomaticChecks,
  getLoupistUpdateSearchEntries,
  getUpdateSearchChannel
} from './loupist-update-search'

export function LoupistUpdateSettings({ query }: { query: string }): React.JSX.Element | null {
  const t = useTranslate()
  const state = useLoupistUpdateState()
  const { channel, status, progress, failure } = state
  const busy = useLocalCliUpdateBusy()
  const icon = useAppStoreKey('settings', (settings) => settings?.appIcon)
  const [saving, setSaving] = useState(false)
  if (
    (channel === 'disabled' && !failure) ||
    !matchesSettingsSearch(query, getLoupistUpdateSearchEntries(getUpdateSearchChannel(state)))
  ) {
    return null
  }
  const store = channel === 'store'
  const action = updateAction(state, t)
  const hint = updateHint(state, t)
  const showCheck = !action || (status === 'available' && (!failure || failure === 'store-check'))
  const running = status === 'downloading' || status === 'restarting'
  const { title, description } = getLoupistAutomaticChecks()
  function setAutomatic(enabled: boolean): void {
    setSaving(true)
    void runLoupistUpdate(enabled ? 'enable' : 'disable').finally(() => setSaving(false))
  }
  return (
    <SettingsGroup
      id="loupist-updates"
      title={t('settings.general.about.title', 'Loupist Updates')}
    >
      {!store && channel !== 'disabled' && (
        <SettingsSwitchRow
          label={title}
          description={<span className="break-keep">{description}</span>}
          checked={state.automatic ?? true}
          disabled={saving}
          onChange={setAutomatic}
        />
      )}
      <SecuritySurface>
        <div data-settings-row="" className="py-3">
          <UpdateStatusRowLayout
            iconUrl={getBuiltInAppIconUrl(icon)}
            appVersion={state.currentVersion ?? null}
            actions={
              running || (store && state.canCheck === false) ? null : (
                <>
                  {showCheck && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canCheckForLoupistUpdates(state)}
                      onClick={() => void runLoupistUpdate('check')}
                    >
                      {action
                        ? t('settings.about.action.check', 'Check')
                        : t('settings.about.action.checkForUpdates', 'Check for updates')}
                    </Button>
                  )}
                  {action && (
                    <Button
                      size="sm"
                      className="max-w-full h-auto min-h-8 whitespace-normal"
                      disabled={action.restart && busy}
                      onClick={action.run}
                    >
                      {action.label}
                    </Button>
                  )}
                </>
              )
            }
            details={
              <>
                {running && (
                  <div className="mt-2">
                    <UpdateProgressBar status={updateStatus(state)} />
                  </div>
                )}
                {hint && <p className="mt-2 text-settings-detail text-muted-foreground">{hint}</p>}
                {failure && channel !== 'disabled' && status !== 'uncertain' && (
                  <Button
                    variant="link-muted"
                    size="xs"
                    onClick={() => void runLoupistUpdate('copy')}
                  >
                    {t('loupist.updates.copyDetails', 'Copy update details')}
                  </Button>
                )}
              </>
            }
          >
            <div
              role="status"
              className={
                failure
                  ? 'text-settings-detail text-destructive'
                  : 'text-settings-detail text-muted-foreground'
              }
            >
              {getLoupistUpdateLabel(state, t)}
              {progress && (
                <span className="ms-2 tabular-nums" dir="ltr">
                  {formatBytes(progress.transferred)} / {formatBytes(progress.total)} ·{' '}
                  {t('loupist.updates.transferRate', '{{rate}}/s', {
                    rate: formatBytes(progress.bytesPerSecond)
                  })}
                </span>
              )}
            </div>
          </UpdateStatusRowLayout>
        </div>
      </SecuritySurface>
    </SettingsGroup>
  )
}
