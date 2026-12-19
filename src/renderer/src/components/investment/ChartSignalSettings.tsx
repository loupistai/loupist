import { useEffect, useId, useState } from 'react'
import { hasAutomationSchedule } from '../../../../shared/automation-event-triggers'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { acceptsWorkspaceSignal } from '../../../../shared/automations/workspace-signal'
import type { Automation } from '../../../../shared/automations/automation-definition'
import { useBotsEnabled } from '@/lib/bot-catalog'
import type { BotRuleView } from '../../../../shared/loupist/bot-rules'
import { BotRuleButton } from './BotRuleButton'
import type { ChartSignalLink } from '../../../../shared/chart'
import { listAutomationsForTarget } from '../automations/hosts/automation-host-client'
import { Button } from '../ui/button'
import { Label } from '../ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'

export type SignalChoice = Pick<ChartSignalLink, 'key' | 'automationId'>

export function ChartSignalSettings({
  workspace,
  chartId,
  outputs,
  tf,
  value,
  change
}: {
  workspace: string
  chartId?: string
  outputs: { key: string; label: string }[]
  tf: string
  value?: (SignalChoice & { blocked?: boolean }) | null
  change: (value: SignalChoice | null) => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [retry, setRetry] = useState(0)
  const signalId = useId()
  const targetId = useId()
  const [key, setKey] = useState(value?.key ?? outputs[0].key)
  const [targets, setTargets] = useState<Automation[] | null>()
  useEffect(() => {
    let active = true
    void listAutomationsForTarget({ kind: 'local' }).then(
      (items) => {
        if (active) {
          setTargets(items.filter((item) => acceptsWorkspaceSignal(item, workspace)))
        }
      },
      () => {
        if (active) {
          setTargets(null)
        }
      }
    )
    return () => {
      active = false
    }
  }, [workspace, retry])
  const botsEnabled = useBotsEnabled()
  const post = botsEnabled && chartId ? window.api?.loupist?.botRules : undefined
  const [botView, setBotView] = useState<BotRuleView | null>()
  useEffect(() => {
    if (!post || !chartId) {
      return
    }
    let active = true
    void post({
      selector: `id:${workspace}`,
      source: { kind: 'chart', target: chartId },
      action: 'list'
    }).then(
      (view) => {
        if (active) {
          setBotView(view)
        }
      },
      () => {
        if (active) {
          setBotView(null)
        }
      }
    )
    return () => {
      active = false
    }
  }, [chartId, workspace, retry, post])
  const botTargets =
    post && botView
      ? botView.rules.flatMap((rule) => {
          const bot = botView.bots.find((b) => b.id === rule.botId)
          return bot && rule.enabled && !rule.consumed
            ? [{ ...rule, name: `${bot.name} · ${rule.name}` }]
            : []
        })
      : []
  const selectedBot = botTargets.find((rule) => rule.id === value?.automationId)
  const selected = targets?.find((item) => item.id === value?.automationId)
  const linked = selected ?? selectedBot
  return (
    <div className="space-y-3 py-3">
      <div className="space-y-2">
        <Label htmlFor={signalId} variant="dialog-field">
          {t('investment.study.signal', 'Signal')}
        </Label>
        <Select
          value={key}
          onValueChange={(next) => {
            setKey(next)
            if (value) {
              change({ key: next, automationId: value.automationId })
            }
          }}
        >
          <SelectTrigger id={signalId} size="sm" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {outputs.map((plot) => (
              <SelectItem key={plot.key} value={plot.key}>
                {plot.label || plot.key}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label htmlFor={targetId} variant="dialog-field">
          {post
            ? t('investment.botRules.target', 'Run an automation')
            : t('investment.study.signalTarget', 'Run an Agent Automation')}
        </Label>
        <Select
          value={value?.automationId ?? 'off'}
          onValueChange={(id) => change(id === 'off' ? null : { key, automationId: id })}
        >
          <SelectTrigger id={targetId} size="sm" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="off">{t('investment.study.signalOff', 'Off')}</SelectItem>
            {value && !linked && (
              <SelectItem value={value.automationId} disabled>
                {targets === undefined || (post && botView === undefined)
                  ? t('investment.study.signalLoading', 'Loading automations…')
                  : t('investment.study.signalMissing', 'Paused or unavailable')}
              </SelectItem>
            )}
            {[...(targets ?? []), ...botTargets].map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {chartId && post && (
          <BotRuleButton
            workspace={workspace}
            disabled={botView === undefined}
            source={{ kind: 'chart', target: chartId }}
            label={outputs.find((plot) => plot.key === key)?.label || key}
            onChanged={(view) => {
              setBotView(view)
              if (view.createdId) {
                change({ key, automationId: view.createdId })
              }
            }}
          />
        )}
        {targets === null || (post && botView === null) ? (
          <div className="flex items-center gap-2 text-xs text-destructive">
            {t('investment.study.signalLoadFailure', 'Could not load automations.')}
            <Button
              variant="outline"
              size="xs"
              type="button"
              onClick={() => {
                setTargets(undefined)
                setBotView(undefined)
                setRetry((n) => n + 1)
              }}
            >
              {t('investment.study.retrySignalList', 'Retry')}
            </Button>
          </div>
        ) : (
          !post &&
          targets?.length === 0 && (
            <p className="text-xs text-muted-foreground">
              {t(
                'investment.study.signalEmpty',
                'Enable an Agent Automation that runs in this existing workspace to link it here.'
              )}
            </p>
          )
        )}
      </div>
      {linked && value?.blocked && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => change({ key, automationId: linked.id })}
        >
          {t('investment.study.reconnectSignal', 'Use the current chart source')}
        </Button>
      )}
      {selected && (
        <p className="text-xs">
          {hasAutomationSchedule(selected)
            ? t(
                'investment.study.timeAndSignal',
                'Runs on signals and on schedule. Next scheduled run {{at}}.',
                {
                  at: new Date(selected.nextRunAt).toLocaleString(locale, {
                    timeZone: selected.timezone,
                    timeZoneName: 'short'
                  })
                }
              )
            : t('investment.study.signalOnly', 'Runs on signals only.')}{' '}
          {selected.runInBackground
            ? t('investment.study.signalBackground', 'Also runs in the background.')
            : t('investment.study.signalForeground', 'Requires Loupist to be open.')}
        </p>
      )}
      {selectedBot && (
        <p className="text-xs">
          {t(
            'investment.botRules.apply',
            'Apply the indicator settings to connect this signal. The bot can use tools and sends results to its Home Chat.'
          )}
        </p>
      )}
      {linked && (
        <p className="max-h-24 overflow-y-auto rounded-md border p-2 text-xs whitespace-pre-wrap wrap-anywhere scrollbar-sleek">
          {linked.prompt}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {t(
          'investment.study.signalRecoveryHelp',
          'When the signal switches on at the close of a new {{tf}} bar, the agent can run once every five minutes. Each run can count toward model usage. Recovered signals are summarized without starting the agent. Editing the script disconnects it.',
          { tf }
        )}
      </p>
    </div>
  )
}
