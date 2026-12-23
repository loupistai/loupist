import { updateAction, updateHint } from '@/app-shell/updates/release-actions'
import { updateStatus as releaseStatus } from '../../../../../shared/loupist/updates'
import {
  getLoupistUpdateLabel,
  openUpdateSettings,
  runLoupistUpdate,
  useLocalCliUpdateBusy,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import { UpdateProgressBar } from '@/components/maintenance/update-card/UpdateProgressBar'
import { SecuritySurface } from '@/components/ui/security-surface'
import { useState } from 'react'
import { CircleAlert, CircleCheck, Clock3, Download, Loader2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { appUpdateNotice } from '@/components/status-bar/attention/attention-update-notices'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { appStoreActions } from '@/store/actions'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import * as model from './sidebar-update-pill-model'

const PILL =
  'mx-2 mb-1.5 flex min-h-8 items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition-colors'
const TRIG =
  'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring'

export function SidebarUpdatePill() {
  const t = useTranslate()
  const release = useLoupistUpdateState()
  const desktop = release.channel !== 'disabled' || !!release.failure
  const legacyStatus = useAppStoreKey('updateStatus')
  const updateStatus = desktop ? releaseStatus(release) : legacyStatus
  const dismissedUpdateVersion = useAppStoreKey('dismissedUpdateVersion')
  const updateUserInitiatedCycle = useAppStoreKey('updateUserInitiatedCycle')
  const localCliBusy = useLocalCliUpdateBusy()
  const [open, setOpen] = useState(false)

  const v = model.deriveSidebarUpdatePillView(
    {
      updateStatus,
      dismissedUpdateVersion: desktop ? null : dismissedUpdateVersion,
      updateUserInitiatedCycle
    },
    { t, localCliBusy }
  )
  if (!v) {
    return null
  }

  const action = desktop ? updateAction(release, t) : null
  const dismissed = desktop && release.dismissed
  const label = dismissed
    ? t('loupist.updates.show', 'Show update')
    : !desktop || v.phase === 'updating'
      ? v.label
      : release.failure || release.channel === 'store' || !release.version
        ? getLoupistUpdateLabel(release, t)
        : release.status === 'ready'
          ? t('settings.about.status.ready', '{{version}} ready', { version: release.version })
          : t('settings.about.status.available', '{{version}} available', {
              version: release.version
            })
  const hint =
    dismissed || release.status !== 'available' || release.failure
      ? undefined
      : release.channel === 'store'
        ? updateHint(release, t)
        : release.channel === 'nsis'
          ? t(
              'loupist.updates.unsignedHint',
              'Unsigned installer. Check SHA256SUMS before running it.'
            )
          : undefined
  const openCard = () => {
    setOpen(false)
    appStoreActions.setUpdateCardCollapsed(false)
  }
  const runApp = () => {
    const s = updateStatus
    const err = v.appKind === 'fail' && s.state === 'error' ? s : null
    const card =
      s.state === 'downloaded' &&
      (s.requiredByTeam || s.requiredByOrca || s.installOnQuit || s.teamRestart)
    if (v.appKind === 'avail' || (err?.failurePhase === 'download' && err.retryable !== false)) {
      void window.api.updater.download()
    } else if (
      (v.appKind === 'ready' || err?.retryAction === 'install') &&
      !v.localCliBusy &&
      !card
    ) {
      setOpen(false)
      void window.api.updater.quitAndInstall()
    } else {
      openCard()
    }
  }
  const onPrimary = () => {
    if (desktop) {
      action?.run()
      return
    }
    const k = v.action?.kind
    if (k === 'restart' || (k === 'update' && v.appKind === 'avail')) {
      runApp()
    } else if (k === 'retry' && v.appKind === 'fail') {
      const err = updateStatus.state === 'error' ? updateStatus : null
      if (!(err?.retryAction === 'install' && v.localCliBusy)) {
        runApp()
      }
    }
  }
  const onDismiss = () => {
    if (desktop) {
      void runLoupistUpdate('dismiss', release.version)
      return
    }
    setOpen(false)
    if (v.dismissAppVer) {
      const store = appStoreActions
      store.dismissUpdate(v.dismissAppVer)
      if (updateStatus.state === 'downloaded' || updateStatus.state === 'error') {
        store.setUpdateCardCollapsed(true)
      }
    }
  }

  const notice = appUpdateNotice(updateStatus, t)
  const [Icon, ic] =
    v.phase === 'updating'
      ? [Loader2, 'animate-spin text-muted-foreground motion-reduce:animate-none']
      : v.phase === 'failed'
        ? [CircleAlert, '']
        : v.appKind === 'ready' || v.appKind === 'ready-man'
          ? [CircleCheck, 'text-status-success']
          : v.appKind === 'wait'
            ? [Clock3, 'text-status-warning-text']
            : [Download, 'text-muted-foreground']
  const tone =
    v.phase === 'failed'
      ? 'bg-destructive/12 text-destructive hover:bg-destructive/18'
      : 'bg-worktree-sidebar-accent/70 text-worktree-sidebar-foreground hover:bg-worktree-sidebar-accent'
  const appMeta =
    v.appVer && !['dl', 'prep', 'fail'].includes(v.appKind) ? `v${v.appVer}` : notice?.status
  const appBtn =
    v.appKind === 'avail'
      ? t('agentCliUpdate.update', 'Update')
      : v.appKind === 'ready'
        ? t('sidebarPill.restart', 'Restart')
        : t('sidebarPill.details', 'Details')

  const trigger = (
    <button
      type="button"
      title={desktop ? undefined : v.title}
      aria-label={desktop ? label : (v.title ?? v.label)}
      onClick={
        desktop
          ? dismissed
            ? () => void runLoupistUpdate('show', release.version)
            : openUpdateSettings
          : undefined
      }
      className={cn(TRIG, desktop && 'flex-auto')}
    >
      <Icon className={cn('size-3.5 shrink-0', ic)} />
      <span
        className={cn(
          'font-medium tabular-nums',
          desktop ? 'break-keep [overflow-wrap:anywhere]' : 'truncate'
        )}
      >
        {label}
      </span>
    </button>
  )
  const primary = desktop ? action : v.action
  const pill = (
    <div
      data-sidebar-update-pill=""
      data-phase={v.phase}
      className={cn(
        PILL,
        tone,
        'flex-wrap gap-y-1',
        dismissed && 'w-fit bg-transparent text-muted-foreground'
      )}
    >
      <span role="status" className="sr-only">
        {v.phase === 'updating' ? t('agentCliUpdate.updating', 'Updating…') : label}
      </span>
      {desktop ? trigger : <PopoverTrigger asChild>{trigger}</PopoverTrigger>}
      {primary && !dismissed && (
        <div className="ms-auto flex max-w-full items-center gap-1">
          <Button
            type="button"
            size="xs"
            className="h-auto min-h-6 min-w-0 shrink whitespace-normal"
            variant={v.phase === 'failed' ? 'destructive-chip' : 'outline'}
            disabled={desktop ? action?.restart && localCliBusy : v.action?.disabled}
            onClick={onPrimary}
          >
            {primary.label}
          </Button>
          {desktop && (release.status === 'available' || release.status === 'ready') && (
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={t('featureTips.chatUiHere.dismiss', 'Dismiss')}
              onClick={onDismiss}
            >
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      )}
      {hint && (
        <span className="w-full break-keep text-2xs text-muted-foreground [overflow-wrap:anywhere]">
          {hint}
        </span>
      )}
      {v.phase === 'updating' && <UpdateProgressBar status={updateStatus} />}
    </div>
  )
  if (desktop) {
    return <SecuritySurface>{pill}</SecuritySurface>
  }
  return (
    <div>
      <Popover open={open} onOpenChange={setOpen}>
        {pill}
        <PopoverContent
          tone="panel"
          side="top"
          align="start"
          sideOffset={6}
          wheelScroll
          aria-label={t('statusBar.attention.updates', 'Updates')}
          className="flex w-80 max-w-[calc(100vw-1rem)] flex-col"
        >
          <div className="flex h-9 items-center gap-2 p-1 ps-3 pe-2">
            {notice?.icon ?? <Download className="size-3.5 shrink-0 text-muted-foreground" />}
            <button
              type="button"
              onClick={openCard}
              className="truncate text-[13px] hover:underline"
            >
              {t('statusBar.attention.orca', 'Orca')}
            </button>
            <span className="ms-auto flex shrink-0 items-center gap-1.5">
              <span dir="ltr" className="text-2xs text-muted-foreground tabular-nums">
                {appMeta}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={v.appKind === 'ready' && v.localCliBusy}
                onClick={() =>
                  v.appKind === 'avail' || v.appKind === 'ready' ? runApp() : openCard()
                }
              >
                {appBtn}
              </Button>
            </span>
          </div>
          {v.canDismiss && (
            <div className="flex shrink-0 items-center justify-end bg-muted/30 px-2 py-1.5">
              <Button type="button" variant="ghost-muted" size="xs" onClick={onDismiss}>
                {t('updates.installOnQuit.later', 'Later')}
              </Button>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  )
}
