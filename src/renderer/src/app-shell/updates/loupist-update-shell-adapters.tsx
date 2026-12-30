import product from '../../../../shared/app-lifecycle/identity/loupist-product.json'
import { useState } from 'react'
import { CircleAlert, CircleCheck, Clock3, Download, Loader2, X } from 'lucide-react'
import { updateAction, updateHint } from '@/app-shell/updates/release-actions'
import {
  getLoupistUpdateLabel,
  openUpdateSettings,
  runLoupistUpdate,
  useLocalCliUpdateBusy,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import { UpdateProgressBar } from '@/components/maintenance/update-card/UpdateProgressBar'
import { SecuritySurface } from '@/components/ui/security-surface'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  updateStatus as releaseStatus,
  type LoupistUpdateState
} from '../../../../shared/loupist/updates'
import * as model from '@/components/sidebar/updates/sidebar-update-pill-model'

const PILL =
  'mx-2 mb-1.5 flex min-h-8 items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition-colors'
const TRIG =
  'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring'

export function isLoupistUpdateEngineActive(release: LoupistUpdateState): boolean {
  return release.channel !== 'disabled' || Boolean(release.failure)
}

export function LoupistSidebarUpdatePill({
  fallback: Fallback
}: {
  fallback: () => React.JSX.Element | null
}): React.JSX.Element | null {
  const t = useTranslate()
  const release = useLoupistUpdateState()
  const desktop = isLoupistUpdateEngineActive(release)
  const updateStatus = releaseStatus(release)
  const updateUserInitiatedCycle = useAppStoreKey('updateUserInitiatedCycle')
  const updateSettingsRun = useAppStoreKey('updateSettingsRun')
  const localCliBusy = useLocalCliUpdateBusy()
  const [, setOpen] = useState(false)

  if (!desktop) {
    return product.orcaReleaseServicesEnabled ? <Fallback /> : null
  }

  const v = model.deriveSidebarUpdatePillView(
    {
      updateStatus,
      dismissedUpdateVersion: null,
      updateUserInitiatedCycle,
      updateSettingsRun
    },
    { t, localCliBusy }
  )
  if (!v) {
    return null
  }

  const action = updateAction(release, t)
  const mustStayVisible = release.failure === 'signature' || release.status === 'uncertain'
  if (release.dismissed && !mustStayVisible) {
    return null
  }
  const label =
    v.phase === 'updating'
      ? v.label
      : release.failure || release.channel === 'store' || !release.version
        ? getLoupistUpdateLabel(release, t)
        : release.status === 'ready'
          ? release.installOnQuit
            ? t('loupist.updates.installOnQuitBadge', '{{version}} installs on quit', {
                version: release.version
              })
            : t('settings.about.status.ready', '{{version}} ready', { version: release.version })
          : t('settings.about.status.available', '{{version}} available', {
              version: release.version
            })
  const hint =
    release.status !== 'available' || release.failure
      ? undefined
      : release.channel === 'store'
        ? updateHint(release, t)
        : release.channel === 'nsis'
          ? t(
              'loupist.updates.unsignedHint',
              'Unsigned installer. Check SHA256SUMS before running it.'
            )
          : undefined
  const canDismiss =
    !mustStayVisible &&
    (release.status === 'available' || release.status === 'ready' || Boolean(release.failure))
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

  return (
    <SecuritySurface>
      <div
        data-sidebar-update-pill=""
        data-phase={v.phase}
        className={cn(PILL, tone, 'flex-wrap gap-y-1')}
      >
        <span role="status" className="sr-only">
          {v.phase === 'updating' ? t('agentCliUpdate.updating', 'Updating…') : label}
        </span>
        <button
          type="button"
          aria-label={label}
          onClick={openUpdateSettings}
          className={cn(TRIG, 'flex-auto')}
        >
          <Icon className={cn('size-3.5 shrink-0', ic)} />
          <span className="font-medium tabular-nums break-keep [overflow-wrap:anywhere]">
            {label}
          </span>
        </button>
        {release.status === 'downloading' && (
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={t('common.cancel', 'Cancel')}
            onClick={() => void runLoupistUpdate('cancel-download')}
          >
            <X className="size-3.5" />
          </Button>
        )}
        {action && release.status !== 'downloading' && (
          <div className="ms-auto flex max-w-full items-center gap-1">
            <Button
              type="button"
              size="xs"
              className="h-auto min-h-6 min-w-0 shrink whitespace-normal"
              variant={v.phase === 'failed' ? 'destructive-chip' : 'outline'}
              disabled={action.restart && localCliBusy}
              onClick={() => action.run()}
            >
              {action.label}
            </Button>
            {canDismiss && (
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={t('loupist.updates.later', 'Later')}
                onClick={() => {
                  setOpen(false)
                  void runLoupistUpdate('dismiss', release.version)
                }}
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
    </SecuritySurface>
  )
}
