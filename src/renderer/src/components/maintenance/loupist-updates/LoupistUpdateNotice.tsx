// @protected-copy scope=file
import { Download, ExternalLink, RotateCw } from 'lucide-react'
import {
  getLoupistUpdateLabel,
  runLoupistUpdate,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { SecuritySurface } from '@/components/ui/security-surface'
import { useTranslate } from '@/i18n/use-translate'

export function LoupistUpdateNotice(): React.JSX.Element | null {
  const t = useTranslate()
  const state = useLoupistUpdateState()
  const { channel, status, version, canInstall, dismissed } = state
  if (dismissed || (channel !== 'nsis' && channel !== 'mac')) {
    return null
  }
  const install = channel === 'mac' && canInstall === true
  if (status === 'uncertain') {
    return (
      <Card size="notice" role="alert">
        <p className="break-keep p-4 text-sm">{getLoupistUpdateLabel(state, t)}</p>
      </Card>
    )
  }
  if (status === 'checking' || (install && (status === 'downloading' || status === 'restarting'))) {
    return (
      <Card size="notice" role="status">
        <div className="flex items-center gap-2 p-4 text-sm">
          <LoadingSpinner className="size-4" />
          {getLoupistUpdateLabel(state, t)}
        </div>
      </Card>
    )
  }
  const ready = install && status === 'ready'
  if (!version || (!ready && status !== 'available')) {
    return null
  }
  const description =
    state.restartDeferred === 'waiting'
      ? t(
          'loupist.updates.waitingDetail',
          'Check running automations and open prompts. Choose Later to cancel. After five minutes, you’ll need to confirm the restart again.'
        )
      : state.restartDeferred === 'review' && ready
        ? t(
            'loupist.updates.deferred',
            'Restart paused. Save your work, finish active tasks and close other Loupist windows before trying again.'
          )
        : channel === 'nsis'
          ? t(
              'loupist.updates.unsigned',
              'The Windows installer is unsigned. Before running it, compare its SHA-256 checksum with SHA256SUMS on GitHub. A match checks the file, but can’t confirm who published it.'
            )
          : ready
            ? t(
                'loupist.updates.save',
                'Save your work before restarting. Loupist will close all windows to install the update.'
              )
            : install
              ? t('loupist.updates.consent', 'Download now and choose when to restart and install.')
              : t(
                  'loupist.updates.manual',
                  'Download the disk image from GitHub to update Loupist manually.'
                )
  return (
    <SecuritySurface>
      <Card size="notice">
        <div className="flex flex-col gap-3 p-4">
          <div role="status" className="space-y-1">
            <h3 className="text-sm font-semibold">{getLoupistUpdateLabel(state, t)}</h3>
            <p className="break-keep text-xs leading-relaxed text-(--notice-description)">
              {description}
            </p>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void runLoupistUpdate('dismiss', version)}
            >
              {t('updates.installBlock.later', 'Later')}
            </Button>
            {state.restartDeferred === 'waiting' ? null : ready ? (
              <Button
                key="restart"
                size="sm"
                onClick={() => void runLoupistUpdate('restart', version)}
              >
                <RotateCw />
                {t('loupist.updates.restart', 'Restart and install')}
              </Button>
            ) : install ? (
              <Button
                key="download"
                size="sm"
                onClick={() => void runLoupistUpdate('download', version)}
              >
                <Download />
                {t('loupist.updates.download', 'Download update')}
              </Button>
            ) : (
              <Button key="view" size="sm" onClick={() => void runLoupistUpdate('view', version)}>
                {t('loupist.updates.view', 'View release')}
                <ExternalLink />
              </Button>
            )}
          </div>
        </div>
      </Card>
    </SecuritySurface>
  )
}
