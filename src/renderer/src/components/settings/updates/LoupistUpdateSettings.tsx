// @protected-copy scope=file
import { useState } from 'react'
import { manualFallbackAction, updateAction, updateHint } from '@/app-shell/updates/release-actions'
import {
  canCheckForLoupistUpdates,
  copyUpdateChecksum,
  formatBlockerSummary,
  getLoupistUpdateLabel,
  getUpdateModeDescription,
  runLoupistUpdate,
  useLocalCliUpdateBusy,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { UpdateProgressBar } from '@/components/maintenance/update-card/UpdateProgressBar'
import { Button } from '@/components/ui/button'
import { SecuritySurface } from '@/components/ui/security-surface'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { updateStatus, type LoupistUpdateMode } from '../../../../../shared/loupist/updates'
import { formatBytes } from '../../../../../shared/text/format-bytes'
import { getBuiltInAppIconUrl } from '../appearance/app-icon-urls'
import { SettingsRow, SettingsSegmentedControl } from '../form-controls/SettingsFormControls'
import { matchesSettingsSearch } from '../search/settings-search'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { getLoupistUpdateSearchEntries, getUpdateSearchChannel } from './loupist-update-search'
import { UpdateStatusRowLayout } from './UpdateStatusRowLayout'

export function LoupistUpdateSettings({ query }: { query: string }): React.JSX.Element | null {
  const t = useTranslate()
  const state = useLoupistUpdateState()
  const { channel, status, progress, failure, manualSha256, blockers, installOnQuit, version } =
    state
  const busy = useLocalCliUpdateBusy()
  const icon = useAppStoreKey('settings', (settings) => settings?.appIcon)
  const [saving, setSaving] = useState(false)
  if (
    isWebClientLocation() ||
    !matchesSettingsSearch(query, getLoupistUpdateSearchEntries(getUpdateSearchChannel(state)))
  ) {
    return null
  }
  const store = channel === 'store'
  const showModeControl = channel === 'mac' || channel === 'nsis'
  const activeMode: LoupistUpdateMode =
    state.mode ?? (state.automatic === false ? 'manual' : 'notify')
  const modeOptions: { value: LoupistUpdateMode; label: string }[] = [
    { value: 'manual', label: t('loupist.updates.modeManual', 'Manual') },
    { value: 'notify', label: t('loupist.updates.modeNotify', 'Notify') },
    ...(channel === 'mac' && state.canInstall
      ? [
          {
            value: 'auto-download' as const,
            label: t('loupist.updates.modeAutoDownload', 'Auto-download')
          }
        ]
      : [])
  ]
  const action = updateAction(state, t, { inSettings: true })
  const hint = updateHint(state, t)
  const blockerSummary = formatBlockerSummary(blockers, t)
  const downloading = status === 'downloading'
  const restarting = status === 'restarting'
  const running = downloading || restarting
  const showCheck =
    channel !== 'disabled' &&
    (!store || state.canCheck !== false) &&
    !running &&
    (!action ||
      status === 'available' ||
      status === 'ready' ||
      failure === 'store-check' ||
      failure === 'writable')
  const showStoreButton = store && action?.command !== 'open-store'
  const showInstallOnQuit = status === 'ready' && state.canInstall === true && Boolean(version)
  const fallbackActions = manualFallbackAction(state, t).filter((item) => {
    if (item.command === action?.command) {
      return false
    }
    return (
      status === 'available' ||
      status === 'ready' ||
      state.canInstall === false ||
      Boolean(failure) ||
      status === 'uncertain'
    )
  })
  const showViewSecondary =
    channel !== 'store' &&
    action?.command === 'download-manual' &&
    !fallbackActions.some((item) => item.command === 'view') &&
    (status === 'available' || status === 'ready' || Boolean(failure))
  const showCopyLink = (Boolean(failure) || status === 'uncertain') && action?.command !== 'copy'

  function setMode(nextMode: LoupistUpdateMode): void {
    setSaving(true)
    void runLoupistUpdate('set-mode', nextMode).finally(() => setSaving(false))
  }

  return (
    <SettingsGroup id="loupist-updates" title={t('settings.general.about.title', 'Updates')}>
      {showModeControl && (
        <SettingsRow
          label={t('loupist.updates.modeLabel', 'Update preference')}
          description={
            <span className="break-keep">{getUpdateModeDescription(activeMode, channel, t)}</span>
          }
          control={
            <SettingsSegmentedControl
              size="sm"
              ariaLabel={t('loupist.updates.modeLabel', 'Update preference')}
              value={activeMode}
              options={modeOptions.map((opt) => ({ ...opt, disabled: saving || restarting }))}
              onChange={setMode}
            />
          }
        />
      )}
      <SecuritySurface>
        <div data-settings-row="" className="py-3">
          <UpdateStatusRowLayout
            iconUrl={getBuiltInAppIconUrl(icon)}
            appVersion={state.currentVersion ?? null}
            actions={
              restarting ? null : downloading ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void runLoupistUpdate('cancel-download')}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
              ) : (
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
                  {showStoreButton && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void runLoupistUpdate('open-store')}
                    >
                      {t('loupist.updates.openStore', 'Open Microsoft Store')}
                    </Button>
                  )}
                  {showInstallOnQuit && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void runLoupistUpdate(
                          installOnQuit ? 'cancel-install-on-quit' : 'install-on-quit',
                          version
                        )
                      }
                    >
                      {installOnQuit
                        ? t('loupist.updates.cancelInstallOnQuit', 'Cancel install on quit')
                        : t('loupist.updates.installOnQuit', 'Install when I quit')}
                    </Button>
                  )}
                  {action &&
                    (action.restart && busy ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex">
                            <Button
                              size="sm"
                              className="max-w-full h-auto min-h-8 whitespace-normal"
                              disabled
                            >
                              {action.label}
                            </Button>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent side="top">
                          {t(
                            'loupist.updates.cliBusyTooltip',
                            'Finish running agent CLI updates before restarting.'
                          )}
                        </TooltipContent>
                      </Tooltip>
                    ) : (
                      <Button
                        size="sm"
                        className="max-w-full h-auto min-h-8 whitespace-normal"
                        disabled={action.restart && busy}
                        onClick={action.run}
                      >
                        {action.label}
                      </Button>
                    ))}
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
                {blockerSummary && (
                  <p className="mt-2 text-settings-detail text-status-warning-text">
                    {blockerSummary}
                  </p>
                )}
                {hint && (
                  <p className="mt-2 break-keep text-settings-detail text-muted-foreground">
                    {hint}
                  </p>
                )}
                {manualSha256 && (channel === 'mac' || channel === 'nsis') && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5">
                    <span className="text-2xs font-medium text-muted-foreground">
                      {t('loupist.updates.sha256Label', 'SHA-256')}
                    </span>
                    <code className="min-w-0 flex-1 break-all font-mono text-2xs text-foreground select-all">
                      {manualSha256}
                    </code>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void copyUpdateChecksum(manualSha256)}
                    >
                      {t('loupist.updates.copySha256', 'Copy SHA-256')}
                    </Button>
                  </div>
                )}
                {(fallbackActions.length > 0 || showViewSecondary || showCopyLink) && (
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    {fallbackActions.map((item) => (
                      <Button key={item.command} variant="link-muted" size="xs" onClick={item.run}>
                        {item.label}
                      </Button>
                    ))}
                    {showViewSecondary && (
                      <Button
                        variant="link-muted"
                        size="xs"
                        onClick={() => void runLoupistUpdate('view', version)}
                      >
                        {t('loupist.updates.view', 'View release')}
                      </Button>
                    )}
                    {showCopyLink && (
                      <Button
                        variant="link-muted"
                        size="xs"
                        onClick={() => void runLoupistUpdate('copy')}
                      >
                        {t('loupist.updates.copyDetails', 'Copy update details')}
                      </Button>
                    )}
                  </div>
                )}
              </>
            }
          >
            <div
              role="status"
              className={
                failure
                  ? 'break-keep text-settings-detail text-destructive'
                  : 'break-keep text-settings-detail text-muted-foreground'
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
