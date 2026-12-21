import { useState } from 'react'
import { ArrowUpRight, Clock, Loader2, Play, X } from 'lucide-react'
import { toast } from 'sonner'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { useNow } from '@/lib/window-activity/use-now'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { Automation } from '../../../../../shared/automations/automation-definition'
import {
  getAutomationRunListedAt,
  type AutomationRun
} from '../../../../../shared/automations/history/automation-run'
import { automationAgentLabel } from '../../automations/authoring/automation-bot-runs-in-chat'
import {
  AutomationRunErrorNotice,
  formatAutomationDateTime,
  formatAutomationRelativeTime,
  getAutomationRunStatusLabel
} from '../../automations/automation-page-parts'
import {
  automationCadenceLabel,
  automationNextRunDisplay
} from '../../automations/details/automation-when-label'
import {
  getAutomationListedTargetFromHostId,
  runAutomationNowForTarget,
  updateAutomationForTarget,
  type AutomationHostTarget
} from '../../automations/hosts/automation-host-client'
import { getLocalAutomationLastRunSnapshot } from '../../automations/listing/automation-list-last-run'
import { openWorkspaceAutomations } from '../../automations/open-workspace-automations'
import { automationRunErrorText } from '../../automations/runs/automation-run-error-copy'
import { formatAutomationRunLabel } from '../../automations/runs/automation-run-identity-label'
import { AutomationRunStatusDot } from '../../automations/runs/AutomationRunStatusDot'
import { inWorkspace } from '../../automations/workspace-automation-scope'
import { openBotAutomation } from '../../bots/bot-automation-open'
import { botErrorMessage } from '../../bots/bot-presentation'
import { useAutomationCardDetails } from '../../native-chat/use-automation-card-details'
import { Button } from '../../ui/button'
import { SheetTitle } from '../../ui/sheet'
import { Switch } from '../../ui/switch'
import type {
  ChatObjectDrawerCloseOptions,
  ChatObjectDrawerTarget
} from './chat-object-drawer-store'

type AutomationTarget = Extract<ChatObjectDrawerTarget, { kind: 'automation' }>

const DRAWER_RECENT_RUNS = 8

function AutomationDrawerContent({
  automation,
  runs,
  hostTarget,
  hostId,
  onSaved,
  onRan,
  onClose
}: {
  automation: Automation
  runs: readonly AutomationRun[]
  hostTarget: AutomationHostTarget
  hostId: ExecutionHostId
  onSaved: () => Promise<void>
  onRan: () => Promise<void>
  onClose: (options?: ChatObjectDrawerCloseOptions) => void
}): React.JSX.Element {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  const now = useNow(60_000)
  const [saving, setSaving] = useState(false)
  const [running, setRunning] = useState(false)
  const agentLabel = automationAgentLabel(automation)
  const whenLabel = automationCadenceLabel(automation, t, intlLocale)
  const nextRun = automationNextRunDisplay(automation, now, t, intlLocale)
  const latestRun = runs[0]
  const lastSnapshot = getLocalAutomationLastRunSnapshot(automation, latestRun, t)
  const lastRelative = formatAutomationRelativeTime(lastSnapshot.at, now, t, intlLocale)
  const latestRunError =
    latestRun?.status === 'dispatch_failed' ? automationRunErrorText(latestRun, agentLabel) : null

  const toggleEnabled = (enabled: boolean): void => {
    setSaving(true)
    void updateAutomationForTarget(automation, { enabled }, hostTarget)
      .then(() => onSaved())
      .catch((error: unknown) => toast.error(botErrorMessage(error)))
      .finally(() => setSaving(false))
  }

  const runNow = (): void => {
    setRunning(true)
    void runAutomationNowForTarget(automation, hostTarget)
      .then(() => {
        toast.message(
          t('auto.components.automations.AutomationsPage.a1bdb57008', 'Automation run queued.')
        )
        return onRan()
      })
      .catch((error: unknown) => toast.error(botErrorMessage(error)))
      .finally(() => setRunning(false))
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-muted/20 p-3">
        <Button type="button" size="xs" disabled={running} onClick={runNow}>
          {running ? (
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
          ) : (
            <Play className="size-3" aria-hidden />
          )}
          {t('investment.programs.run', 'Run now')}
        </Button>
        <label className="ml-auto inline-flex items-center gap-2 text-xs text-muted-foreground">
          <span>
            {automation.enabled
              ? t('auto.components.automations.AutomationDetail.active', 'Active')
              : t('auto.components.automations.enablement.paused', 'Paused')}
          </span>
          <Switch
            size="compact"
            checked={automation.enabled}
            disabled={saving}
            pending={saving ? 'saving' : undefined}
            onCheckedChange={toggleEnabled}
            aria-label={
              automation.enabled
                ? t('bots.automations.pause', 'Pause {{name}}', { name: automation.name })
                : t('bots.automations.resume', 'Resume {{name}}', { name: automation.name })
            }
          />
        </label>
      </div>

      {latestRunError ? (
        <AutomationRunErrorNotice
          label={t(
            'auto.components.automations.AutomationDetail.lastRunFailed',
            'Last run failed.'
          )}
          error={latestRunError}
        />
      ) : null}

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs">
        <dt className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('auto.components.automations.AutomationDetail.repeats', 'Repeats')}
        </dt>
        <dd className="min-w-0 break-words text-foreground">{whenLabel}</dd>
        <dt className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('auto.components.automations.AutomationDetail.578ff46987', 'Next run')}
        </dt>
        <dd className="min-w-0 break-words text-foreground">{nextRun.label}</dd>
        <dt className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('auto.components.automations.AutomationDetail.2df8970cd5', 'Agent')}
        </dt>
        <dd className="min-w-0 break-words text-foreground">{agentLabel}</dd>
        <dt className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('auto.components.automations.AutomationDetail.a7c312430d', 'Last run')}
        </dt>
        <dd className="min-w-0 break-words text-foreground">
          {lastSnapshot.tone === 'never'
            ? t('auto.components.automations.AutomationDetail.notRunYet', 'Not run yet')
            : [lastSnapshot.statusLabel, lastRelative].filter(Boolean).join(' · ') ||
              formatAutomationDateTime(lastSnapshot.at, t, intlLocale)}
        </dd>
      </dl>

      {automation.prompt ? (
        <section className="space-y-1.5">
          <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t('components.native-chat.automationRun.instructions', 'Instructions')}
          </h3>
          <p className="line-clamp-5 whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-foreground">
            {automation.prompt}
          </p>
        </section>
      ) : null}

      <section className="space-y-2 border-t border-border/60 pt-4">
        <div className="flex items-center justify-between">
          <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t('auto.components.automations.recentRuns.title', 'Recent runs')}
          </h3>
          <span className="text-2xs tabular-nums text-muted-foreground">{runs.length}</span>
        </div>
        {runs.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('auto.components.automations.AutomationRunHistory.402651bfb6', 'No runs yet.')}
          </p>
        ) : (
          <ul className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
            {runs.map((run) => {
              const listedAt = getAutomationRunListedAt(run)
              const showStatus = run.status !== 'completed'
              return (
                <li key={run.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onClose({ restoreFocus: false })
                      openBotAutomation(hostId, automation.id, run.id)
                    }}
                    className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <AutomationRunStatusDot status={run.status} />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {formatAutomationRunLabel(run, t, intlLocale)}
                      {showStatus ? (
                        <span
                          className={cn(
                            'ml-1.5',
                            run.status === 'dispatch_failed'
                              ? 'text-destructive'
                              : 'text-muted-foreground'
                          )}
                        >
                          {getAutomationRunStatusLabel(run.status, t)}
                        </span>
                      ) : null}
                    </span>
                    <span
                      className="shrink-0 tabular-nums text-muted-foreground"
                      title={formatAutomationDateTime(listedAt, t, intlLocale)}
                    >
                      {formatAutomationRelativeTime(listedAt, now, t, intlLocale) ??
                        formatAutomationDateTime(listedAt, t, intlLocale)}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}

export function AutomationDrawerBody({
  target,
  onClose
}: {
  target: AutomationTarget
  onClose: (options?: ChatObjectDrawerCloseOptions) => void
}): React.JSX.Element {
  const t = useTranslate()
  const runtimeEnvironments = useAppStoreKey('runtimeEnvironments')
  const hostTarget = getAutomationListedTargetFromHostId(target.hostId, { runtimeEnvironments })
  const environmentId = hostTarget.kind === 'environment' ? hostTarget.environmentId : null
  const { details, reload } = useAutomationCardDetails(
    environmentId,
    target.automationId,
    DRAWER_RECENT_RUNS
  )
  const outOfScope =
    details.status === 'ready' &&
    target.scope !== undefined &&
    !inWorkspace(details.automation, target.scope, target.roomBotId)
  const automation = details.status === 'ready' && !outOfScope ? details.automation : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-dialog-surface text-foreground">
      <header className="flex items-start justify-between gap-3 border-b border-border/60 px-4 py-3 pr-[max(1rem,var(--window-controls-width,0px))]">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
            <Clock className="size-3 shrink-0" aria-hidden />
            <span className="truncate">
              {target.workspaceName
                ? `${t('investment.automations.label', 'Automation')} · ${target.workspaceName}`
                : t('investment.automations.label', 'Automation')}
            </span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <SheetTitle className="min-w-0">
              <span className="block truncate">
                {automation?.name ?? t('investment.automations.label', 'Automation')}
              </span>
            </SheetTitle>
            {automation ? (
              <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  aria-hidden
                  className={cn(
                    'size-2 rounded-full',
                    automation.enabled ? 'bg-status-success' : 'bg-muted-foreground/60'
                  )}
                />
                {automation.enabled
                  ? t('auto.components.automations.AutomationDetail.active', 'Active')
                  : t('auto.components.automations.enablement.paused', 'Paused')}
              </span>
            ) : null}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => onClose()}
          aria-label={t('investment.programs.closeDrawer', 'Close')}
        >
          <X />
        </Button>
      </header>

      <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {details.status === 'loading' ? (
          <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            {t('components.native-chat.automationSaved.loading', 'Loading')}
          </p>
        ) : details.status === 'deleted' ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t('components.native-chat.automationSaved.deleted', 'This automation was deleted')}
          </p>
        ) : details.status === 'error' ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>
              {t(
                'components.native-chat.automationSaved.loadFailed',
                'Couldn’t read this automation'
              )}
            </span>
            <Button type="button" variant="outline" size="xs" onClick={() => void reload()}>
              {t('investment.programs.tryAgain', 'Try again')}
            </Button>
          </div>
        ) : outOfScope ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t('investment.unavailable', 'This view is unavailable in the current workspace.')}
          </p>
        ) : (
          <AutomationDrawerContent
            automation={details.automation}
            runs={details.runs}
            hostTarget={hostTarget}
            hostId={target.hostId}
            onSaved={reload}
            onRan={reload}
            onClose={onClose}
          />
        )}
      </div>

      {automation ? (
        <footer className="flex items-center justify-end border-t border-border/60 px-4 py-3">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              onClose({ restoreFocus: false })
              if (target.scope && !target.roomBotId) {
                openWorkspaceAutomations({
                  page: 'detail',
                  automationId: target.automationId,
                  hostId: target.hostId
                })
              } else {
                openBotAutomation(target.hostId, target.automationId, null)
              }
            }}
          >
            {t('investment.programs.openInAutomations', 'Open in Automations')}
            <ArrowUpRight className="size-3.5" aria-hidden />
          </Button>
        </footer>
      ) : null}
    </div>
  )
}
