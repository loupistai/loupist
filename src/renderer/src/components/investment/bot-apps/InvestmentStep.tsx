import { useMcpServers } from '@/components/settings/mcp-servers/use-mcp-servers'
import { openMcpServersSettings } from '@/components/settings/navigation/open-mcp-servers-settings'
import { showMcpServerChangeToast } from '@/components/settings/mcp-servers/mcp-server-change-toast'
import { useMountedRef } from '@/hooks/useMountedRef'
import { openAppHttpLink } from '@/lib/browser/navigation/app-http-link-open'
import type { McpServer } from '../../../../../shared/mcp-servers/mcp-servers'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { getRuntimeTargetHostId } from '@/runtime/rpc/targets/runtime-client-target'
import { emitMcpServersChangedWindowEvent } from '@/lib/mcp-servers-changed-window-event'
import React, { useEffect, useId, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { toast } from 'sonner'
import { BotAppStepHeader, BotAppStepHeading } from '@/components/bots/apps/BotAppStepParts'
import { CustomAppStep } from '@/components/bots/apps/BotAppUrlStep'
import type { CatalogStepProps } from '@/components/bots/apps/bot-app-catalog-plugins'
import { changed } from '@/components/bots/bot-tools-revision'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { botTarget, callBotRpc } from '@/lib/bot-hosts'
import { useTranslate } from '@/i18n/use-translate'
import type { BotOwnTool } from '../../../../../shared/bot-tools'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { privateBot } from '../../../../../shared/loupist/private-bot'
import { investmentProfile } from '../../../../../shared/loupist/investment-profiles'
import { INVESTMENT_APPS } from '../../../../../shared/loupist/investment-apps'
import {
  setupError,
  AppMark,
  accessBadge,
  appLine,
  hasTradingEnvironment
} from './investment-app-presentation'
import { ReadGrants, type GrantSelection } from './ReadGrants'
import { InvestmentFields, fieldsValid, type FieldValues } from './InvestmentFields'

type BotSetup = CatalogStepProps & { previous?: BotOwnTool }
type Profile = McpServer & Pick<BotOwnTool, 'managed'>
type ProfileSetup = {
  bot?: undefined
  id: string
  previous?: Profile
  target: RuntimeClientTarget
  onBack: () => void
  onClose: () => void
  onManage: (server: McpServer) => void
}

export function InvestmentStep(props: BotSetup) {
  const t = useTranslate()
  const { list, error, reload } = useMcpServers(botTarget(props.bot))
  if (!list) {
    return (
      <>
        <BotAppStepHeader onBack={props.onBack} onClose={props.onClose} />
        <div role="status" className="space-y-3 px-6 pb-6 text-sm">
          {error ?? t('settings.mcpServers.loading', 'Reading MCP servers…')}
          {error ? (
            <Button size="sm" onClick={reload}>
              {t('settings.mcpServers.retry', 'Retry')}
            </Button>
          ) : null}
        </div>
      </>
    )
  }
  const profile = investmentProfile(list.servers, props.id)
  return <InvestmentSetup {...props} profile={profile} />
}

export function InvestmentSetup(
  props: (BotSetup & { profile?: Profile }) | ProfileSetup
): React.JSX.Element | null {
  const { bot, id, onBack, onClose, previous } = props
  const target = bot ? botTarget(bot) : props.target
  const [profile] = useState(bot ? props.profile : undefined)
  const reuse = Boolean(profile)
  const priorEnvironment = (profile ?? previous)?.managed?.meta?.environment
  const app = INVESTMENT_APPS.find((entry) => entry.id === id)
  const t = useTranslate()
  const environmentId = useId()
  const ordersId = useId()
  const [fields, setFields] = useState<FieldValues>({})
  const [environment, setEnvironment] = useState<'paper' | 'live'>(
    app?.id === 'alpaca' || (app?.paper && priorEnvironment !== 'live') ? 'paper' : 'live'
  )
  const [reviewVersion, setReviewVersion] = useState(0)
  const [grants, setGrants] = useState<GrantSelection>()
  const [orders, setOrders] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(false)
  const [saved, setSaved] = useState<BotOwnTool | null>(null)
  const mounted = useMountedRef()
  useEffect(() => {
    if (!busy) {
      return
    }
    const timer = setTimeout(() => setProgress(true), 200)
    return () => clearTimeout(timer)
  }, [busy])
  if (!app) {
    return null
  }
  const logo = <AppMark app={app} size="lg" />
  const line = appLine(app, t)
  if (saved && bot) {
    return (
      <CustomAppStep
        bot={bot}
        preset={{ name: saved.name, title: app.name, url: saved.detail, logo, line, saved }}
        onBack={onBack ?? onClose}
        onClose={onClose}
        onManage={props.onManage}
      />
    )
  }
  // A remote bot is local to the host that receives the setup request.
  const eligible = !bot || privateBot({ ...bot, hostId: LOCAL_EXECUTION_HOST_ID })
  const canConfigureOrders = app.orders && (!profile || profile.managed?.meta?.account === true)
  const accountField = app.fields.find((field) => field.key.endsWith('_ACCOUNT'))
  const canRotate =
    !app.orders ||
    Boolean(
      accountField &&
      (!accountField.optional ||
        (previous?.managed?.meta?.account === true && fields[accountField.key]?.trim()))
    )
  const allowOrders = getRuntimeTargetHostId(target) === LOCAL_EXECUTION_HOST_ID
  const valid = profile
    ? !profile.keyMissing && (!orders || profile.managed?.meta?.account === true)
    : fieldsValid(app, fields, orders)
  const submit = async (): Promise<void> => {
    if (busy || !eligible || !valid || (orders && !allowOrders)) {
      return
    }
    setError(null)
    setBusy(true)
    try {
      const managedApp = {
        provider: 'investment',
        id,
        fields: profile
          ? {}
          : Object.fromEntries(Object.entries(fields).filter(([, value]) => value)),
        options: { environment, orders, ...(profile ? { profileId: profile.id } : {}) },
        replace: Boolean(previous)
      }
      if (!bot && previous && grants && window.api?.loupist?.investmentGrants) {
        await window.api.loupist.investmentGrants({
          profileId: previous.id,
          apply: { ...grants, rotate: managedApp }
        })
        emitMcpServersChangedWindowEvent(getRuntimeTargetHostId(target))
        changed()
        if (mounted.current) {
          onClose()
        }
      } else if (!bot) {
        const { server } = await callRuntimeRpc<{ server: McpServer }>(
          target,
          'mcpServers.add',
          { managedApp },
          { responseTimeoutMs: 60_000 }
        )
        emitMcpServersChangedWindowEvent(getRuntimeTargetHostId(target))
        changed()
        void showMcpServerChangeToast(target, app.name)
        if (mounted.current) {
          props.onManage(server)
        }
      } else {
        const { tool } = await callBotRpc<{ tool: BotOwnTool }>(
          bot,
          'bots.tools.add',
          { botId: bot.id, managedApp },
          { responseTimeoutMs: 60_000 }
        )
        if (!profile) {
          emitMcpServersChangedWindowEvent(bot.hostId)
        }
        changed()
        if (mounted.current) {
          setFields({})
          setSaved(tool)
        } else {
          toast.success(
            t('bots.apps.custom.done', '{{app}} is on {{bot}}', { app: app.name, bot: bot.name })
          )
        }
      }
    } catch (failure) {
      if (!bot && grants) {
        setGrants(undefined)
        setReviewVersion((version) => version + 1)
        emitMcpServersChangedWindowEvent(getRuntimeTargetHostId(target))
        changed()
      }
      const message = setupError(failure, t)
      if (mounted.current) {
        setError(message)
      } else {
        toast.error(app.name, { description: message })
      }
    }
    setBusy(false)
    setProgress(false)
  }
  return (
    <>
      <BotAppStepHeader onBack={busy ? undefined : onBack} onClose={onClose} />
      <form
        className="scrollbar-sleek min-h-0 overflow-y-auto px-6 pt-1 pb-6 [overflow-wrap:anywhere] [&:lang(ko)]:break-keep"
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <BotAppStepHeading logo={logo} title={app.name} line={line} />
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <p className="text-xs text-muted-foreground">
            {reuse
              ? t(
                  'investment.apps.reuse',
                  'Use the saved connection with separate order settings for this bot.'
                )
              : !bot && previous
                ? t(
                    'investment.apps.replace',
                    'Reconnect selected bots for read-only access to the same account. Other direct links expire.'
                  )
                : t(
                    'investment.apps.projects',
                    'Projects and private bots that use your MCP servers follow the workspace and agent settings.'
                  )}
          </p>
          {!eligible ? (
            <p role="alert" className="text-xs text-muted-foreground">
              {t('investment.apps.private', 'Requires an active private bot without mirrors.')}
            </p>
          ) : null}
          {!bot &&
          previous &&
          app.kind !== 'local' &&
          getRuntimeTargetHostId(target) === LOCAL_EXECUTION_HOST_ID ? (
            <ReadGrants
              key={`${environment}-${orders}-${canRotate}-${reviewVersion}`}
              profile={previous}
              onReview={setGrants}
              canRotate={
                !orders &&
                previous.managed?.meta?.orders !== true &&
                priorEnvironment === environment &&
                previous.managed?.meta?.auth !== 'oauth' &&
                canRotate
              }
            />
          ) : null}
          {profile ? (
            <>
              {profile.keyMissing ? (
                <p role="alert" className="text-sm text-destructive">
                  {t('bots.toolApp.keyMissing', 'Saved key is missing')}
                </p>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                type="button"
                onClick={() => {
                  onClose()
                  openMcpServersSettings(target)
                }}
              >
                {t('investment.apps.connections', 'Investment connections')}
              </Button>
            </>
          ) : null}
          {app.kind === 'local' && !reuse ? (
            <p className="text-sm">
              {t(
                'investment.apps.install',
                'Install and configure {{command}} on the bot’s computer first. Loupist will run it for read-only requests.',
                { command: app.command }
              )}
            </p>
          ) : null}
          {app.paper && !reuse ? (
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor={environmentId}>
                {t('investment.apps.environment', 'Environment')}
              </Label>
              <Select
                value={environment}
                disabled={busy}
                onValueChange={(next) => {
                  if (next === 'live' || next === 'paper') {
                    setGrants(undefined)
                    setEnvironment(next)
                    setOrders(false)
                    setError(null)
                  }
                }}
              >
                <SelectTrigger id={environmentId}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="paper">
                    {t('investment.apps.paper', 'Paper trading')}
                  </SelectItem>
                  <SelectItem value="live">{t('investment.apps.live', 'Live trading')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {!reuse ? (
            <InvestmentFields
              app={app}
              fields={fields}
              orders={orders}
              onField={(key, value) => {
                if (key === accountField?.key && accountField.optional && !value.trim()) {
                  setGrants(undefined)
                }
                setFields((current) => ({ ...current, [key]: value }))
                setError(null)
              }}
            />
          ) : null}
          {hasTradingEnvironment(app) ? (
            <div className="space-y-2 border-t pt-3">
              {canConfigureOrders ? (
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor={ordersId}>{t('investment.apps.orders', 'Allow orders')}</Label>
                  <Switch
                    id={ordersId}
                    disabled={!allowOrders || busy}
                    checked={orders}
                    onCheckedChange={(enabled) => {
                      setOrders(enabled)
                      setGrants(undefined)
                    }}
                  />
                </div>
              ) : null}
              {accessBadge(environment, orders, t)}
              {canConfigureOrders && environment === 'live' ? (
                <p className="text-xs text-muted-foreground">
                  {allowOrders
                    ? t(
                        'investment.apps.warning',
                        'With orders enabled, live orders go directly to the broker without another confirmation.'
                      )
                    : t(
                        'investment.apps.remote',
                        'Enable orders on the computer running this connection.'
                      )}
                </p>
              ) : null}
            </div>
          ) : null}
        </fieldset>
        {error ? (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="link"
            size="inlineText"
            onClick={(event) => openAppHttpLink(app.docs, { event })}
          >
            {t('investment.apps.guide', 'Setup guide')} <ExternalLink className="size-3.5" />
          </Button>
          <Button type="submit" size="sm" disabled={busy || !eligible || !valid}>
            {progress
              ? t('bots.apps.mcp.adding', 'Adding {{app}}…', { app: app.name })
              : previous
                ? t('investment.apps.reconnect', 'Reconnect')
                : profile
                  ? t('investment.apps.use', 'Use saved connection')
                  : t('bots.apps.add', 'Add')}
          </Button>
        </div>
      </form>
    </>
  )
}
