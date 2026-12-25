import { Button } from '@/components/ui/button'
import type { AutomationRun } from '../../../../../shared/automations/history/automation-run'
import { hasAutomationSchedule } from '../../../../../shared/automation-event-triggers'
import { useEffect, useState } from 'react'
import { Switch } from '@/components/ui/switch'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { Automation } from '../../../../../shared/automations/automation-definition'

export function AutomationBackground({
  automation,
  runs,
  onOpenRun
}: {
  automation: Automation
  runs: AutomationRun[]
  onOpenRun: (run: AutomationRun) => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const control = window.api?.loupist?.automationBackground
  const { id, updatedAt, runInBackground } = automation
  const [available, setAvailable] = useState<boolean | null>(null)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current = true
    void control?.({ id, updatedAt })
      .then((value) => {
        if (current) {
          setAvailable(value)
        }
      })
      .catch(() => {
        if (current) {
          setAvailable(null)
        }
      })
    return () => {
      current = false
    }
  }, [id, updatedAt, control])
  if (available === null || !control) {
    return null
  }
  const unconfirmed = runs.find(
    (run) => run.automationId === id && run.unconfirmed && !run.reviewedAt
  )
  const replaced = runs.find((run) => run.automationId === id)?.replacedFrom
  const change = async (patch: {
    enabled?: boolean
    retryUnavailable?: boolean
    reviewedRunId?: string
  }) => {
    setPending(true)
    setFailed(false)
    try {
      await control({ id, updatedAt, ...patch })
    } catch {
      setFailed(true)
    }
    setPending(false)
  }
  return (
    <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-card">
      {unconfirmed && automation.overlap === 'latest' ? (
        <div className="space-y-2 px-4 py-3">
          <p className="text-sm text-foreground">
            {t(
              'automations.reviewBeforeResuming',
              'Loupist could not confirm that the previous run ended. Check its result before resuming.'
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => onOpenRun(unconfirmed)}>
              {t('automations.reviewRun', 'Review run')}
            </Button>
            <Button
              size="sm"
              disabled={pending}
              onClick={() => void change({ reviewedRunId: unconfirmed.id })}
            >
              {t('automations.releaseHold', 'I verified it stopped. Resume schedule')}
            </Button>
          </div>
        </div>
      ) : null}
      {replaced != null ? (
        <p className="px-4 py-2.5 text-xs text-muted-foreground tabular-nums">
          {t(
            'automations.replacedSlot',
            'Skipped the time at {{time}} in favor of the latest scheduled run.',
            { time: new Date(replaced).toLocaleString(locale) }
          )}
        </p>
      ) : null}
      {hasAutomationSchedule(automation) ? (
        <div className="space-y-1 px-4 py-3">
          <label className="flex items-center justify-between gap-3 text-sm font-medium text-foreground">
            {t('automations.retryUnavailable', 'Retry once if the agent cannot start')}
            <Switch
              checked={automation.retryUnavailable === true}
              disabled={pending}
              onCheckedChange={(enabled) => void change({ retryUnavailable: enabled })}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            {t(
              'automations.retryUnavailableNote',
              'Retries a scheduled run only if the host was unavailable before launch, within its grace period and before the next scheduled run.'
            )}
          </p>
        </div>
      ) : null}
      {available ? (
        <div className="space-y-1 px-4 py-3">
          <label className="flex items-center justify-between gap-3 text-sm font-medium text-foreground">
            {t('automations.background', 'Continue after closing Loupist')}
            <Switch
              checked={runInBackground === true}
              disabled={pending || (!automation.enabled && !runInBackground)}
              onCheckedChange={(enabled) => void change({ enabled })}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            {t(
              'automations.backgroundNote',
              'Resumes at login. Runs can use your agent and precheck while the app is closed. Review this option after editing the automation.'
            )}
          </p>
        </div>
      ) : null}
      {failed ? (
        <p role="alert" className="px-4 py-2.5 text-xs text-destructive">
          {t(
            'automations.backgroundFailed',
            'Could not save this setting. Refresh the automation and try again.'
          )}
        </p>
      ) : null}
    </div>
  )
}
