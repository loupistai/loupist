// @protected-copy scope=file
import { Download, ExternalLink, RotateCw } from 'lucide-react'
import {
  getLoupistUpdateLabel,
  interruptLabel,
  runLoupistUpdate,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import {
  Dialog,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogContent,
  DialogFooter
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { SecuritySurface } from '@/components/ui/security-surface'
import { useTranslate } from '@/i18n/use-translate'

export function LoupistUpdateNotice(): React.JSX.Element | null {
  const t = useTranslate()
  const state = useLoupistUpdateState()
  const { channel, status, version, canInstall, dismissed } = state
  const { review, failure } = state
  if (dismissed || (!failure && channel !== 'nsis' && channel !== 'mac')) {
    return null
  }
  const install = channel === 'mac' && canInstall === true
  const details = (
    <Button variant="ghost" size="sm" onClick={() => void runLoupistUpdate('copy')}>
      {t('loupist.updates.copyDetails', 'Copy update details')}
    </Button>
  )
  if (review) {
    const cancel = () => void runLoupistUpdate('cancel', review.token)
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) {
            cancel()
          }
        }}
      >
        <DialogContent surface="security">
          <DialogHeader>
            <DialogTitle>
              {t('loupist.updates.reviewTitle', 'Restart and interrupt this work?')}
            </DialogTitle>
            <DialogDescription>
              {t(
                'loupist.updates.reviewBody',
                'Restarting stops these tasks, declines pending requests and discards unsaved edits. Only programs set to start automatically will resume.'
              )}
            </DialogDescription>
          </DialogHeader>
          <ul className="scrollbar-sleek max-h-[40vh] list-disc space-y-1 overflow-y-auto pl-5 text-sm">
            {review.items.map(({ id, code, label }) => (
              <li key={id} className="break-words">
                {interruptLabel(code, t)} <bdi>{label}</bdi>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="ghost" onClick={cancel}>
              {t('loupist.updates.cancelRestart', 'Cancel')}
            </Button>
            <Button onClick={() => void runLoupistUpdate('confirm', review.token)}>
              {t('loupist.updates.restartNow', 'Restart now')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }
  if (status === 'uncertain' || (failure && status !== 'ready' && status !== 'available')) {
    return (
      <Card size="notice" role="alert">
        <div className="space-y-2 p-4 text-sm">
          <p className="break-keep">{getLoupistUpdateLabel(state, t)}</p>
          {details}
          {channel !== 'disabled' && status !== 'uncertain' && (
            <Button size="sm" onClick={() => void runLoupistUpdate('check')}>
              {t('loupist.updates.show', 'Show update')}
            </Button>
          )}
        </div>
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
    channel === 'nsis'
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
              {description}{' '}
              {channel === 'nsis' &&
                t(
                  'loupist.updates.quitBefore',
                  'Use Quit Completely before running the installer.'
                )}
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
            {failure && details}
            {ready ? (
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
