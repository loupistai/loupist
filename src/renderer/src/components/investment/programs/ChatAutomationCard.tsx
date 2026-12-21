import { useState } from 'react'
import { Clock, Loader2, Play } from 'lucide-react'
import { toast } from 'sonner'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { useNow } from '@/lib/window-activity/use-now'
import { toSshExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { Automation } from '../../../../../shared/automations/automation-definition'
import {
  getAutomationRunListedAt,
  type AutomationRun
} from '../../../../../shared/automations/history/automation-run'
import { automationAgentLabel } from '../../automations/authoring/automation-bot-runs-in-chat'
import {
  formatAutomationDateTime,
  formatAutomationRelativeTime,
  getAutomationRunStatusLabel
} from '../../automations/automation-page-parts'
import {
  automationCadenceLabel,
  automationNextRunDisplay
} from '../../automations/details/automation-when-label'
import {
  runAutomationNowForTarget,
  updateAutomationForTarget,
  type AutomationHostTarget
} from '../../automations/hosts/automation-host-client'
import { automationRunErrorText } from '../../automations/runs/automation-run-error-copy'
import { AutomationRunStatusDot } from '../../automations/runs/AutomationRunStatusDot'
import { inWorkspace } from '../../automations/workspace-automation-scope'
import { botErrorMessage } from '../../bots/bot-presentation'
import {
  NativeChatCardAvatar,
  NativeChatCardFrame,
  NativeChatCardStatus
} from '../../native-chat/NativeChatCardFrame'
import { useAutomationCardDetails } from '../../native-chat/use-automation-card-details'
import { Button } from '../../ui/button'
import { Switch } from '../../ui/switch'
import type { Context } from '../investment-context'
import { openChatObjectDrawer } from './chat-object-drawer-store'

function automationMatchesScope(automation: Automation, scope: Context): boolean {
  if (inWorkspace(automation, scope)) {
    return true
  }
  if (!scope.projectId || automation.projectId !== scope.projectId || automation.once) {
    return false
  }
  return automation.executionTargetType === 'ssh'
    ? scope.host === toSshExecutionHostId(automation.executionTargetId)
    : !scope.host.startsWith('ssh:')
}

function LatestRunSummary({
  automation,
  latestRun,
  now
}: {
  automation: Automation
  latestRun: AutomationRun | undefined
  now: number
}): React.JSX.Element {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  if (!latestRun) {
    return (
      <p className="text-xs text-muted-foreground">
        {t('auto.components.automations.AutomationRunHistory.402651bfb6', 'No runs yet.')}
      </p>
    )
  }
  const listedAt = getAutomationRunListedAt(latestRun)
  const relative = formatAutomationRelativeTime(listedAt, now, t, intlLocale)
  const errorText =
    latestRun.status === 'dispatch_failed'
      ? automationRunErrorText(latestRun, automationAgentLabel(automation))
      : null
  return (
    <div className="space-y-1 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <AutomationRunStatusDot status={latestRun.status} />
        <span
          className={cn(
            'min-w-0 truncate',
            latestRun.status === 'dispatch_failed' ? 'text-destructive' : 'text-foreground'
          )}
        >
          {getAutomationRunStatusLabel(latestRun.status, t)}
          {latestRun.title ? ` · ${latestRun.title}` : ''}
        </span>
        <span
          className="ml-auto shrink-0 tabular-nums text-muted-foreground"
          title={formatAutomationDateTime(listedAt, t, intlLocale)}
        >
          {relative ?? formatAutomationDateTime(listedAt, t, intlLocale)}
        </span>
      </div>
      {errorText ? <p className="text-destructive [overflow-wrap:anywhere]">{errorText}</p> : null}
    </div>
  )
}

export function ChatAutomationCard({
  automationId,
  scope,
  environmentId
}: {
  automationId: string
  scope: Context
  environmentId: string | null
}): React.JSX.Element | null {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  const now = useNow(60_000)
  const { details, reload, replace } = useAutomationCardDetails(environmentId, automationId, 1)
  const [saving, setSaving] = useState(false)
  const [running, setRunning] = useState(false)

  if (details.status !== 'ready' || !automationMatchesScope(details.automation, scope)) {
    return null
  }
  const { automation, runs } = details
  const target: AutomationHostTarget =
    environmentId === null ? { kind: 'local' } : { kind: 'environment', environmentId }
  const whenLabel = automationCadenceLabel(automation, t, intlLocale)
  const nextRun = automationNextRunDisplay(automation, now, t, intlLocale)

  const toggleEnabled = (enabled: boolean): void => {
    setSaving(true)
    void updateAutomationForTarget(automation, { enabled }, target)
      .then(replace)
      .catch((error: unknown) => toast.error(botErrorMessage(error)))
      .finally(() => setSaving(false))
  }

  const runNow = (): void => {
    setRunning(true)
    void runAutomationNowForTarget(automation, target)
      .then(() => {
        toast.message(
          t('auto.components.automations.AutomationsPage.a1bdb57008', 'Automation run queued.')
        )
        reload()
      })
      .catch((error: unknown) => toast.error(botErrorMessage(error)))
      .finally(() => setRunning(false))
  }

  return (
    <div className="mt-3">
      <NativeChatCardFrame
        avatar={
          <NativeChatCardAvatar>
            <Clock className="size-4" aria-hidden />
          </NativeChatCardAvatar>
        }
        heading={
          <>
            {t('investment.automations.label', 'Automation')} · {scope.workspaceName}
          </>
        }
        title={automation.name}
        status={
          <NativeChatCardStatus tone={automation.enabled ? 'success' : 'muted'}>
            {automation.enabled
              ? t('auto.components.automations.AutomationDetail.active', 'Active')
              : t('auto.components.automations.enablement.paused', 'Paused')}
          </NativeChatCardStatus>
        }
        footer={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="outline" size="xs" disabled={running} onClick={runNow}>
              {running ? (
                <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <Play className="size-3" aria-hidden />
              )}
              {t('investment.programs.run', 'Run now')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() =>
                openChatObjectDrawer({
                  kind: 'automation',
                  automationId: automation.id,
                  hostId: scope.host,
                  workspaceName: scope.workspaceName
                })
              }
            >
              {t('investment.programs.details', 'Details')}
            </Button>
            <label className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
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
        }
      >
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="[overflow-wrap:anywhere]">{whenLabel}</span>
            <span aria-hidden>·</span>
            <span>
              {t('auto.components.automations.AutomationDetail.578ff46987', 'Next run')}:{' '}
              {nextRun.label}
            </span>
          </div>
          <div className="border-t border-border/60 pt-2">
            <LatestRunSummary automation={automation} latestRun={runs[0]} now={now} />
          </div>
        </div>
      </NativeChatCardFrame>
    </div>
  )
}
