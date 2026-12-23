// @protected-copy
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
import React, { useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { toast } from 'sonner'
import { BotAppStepHeader, BotAppStepHeading } from '@/components/bots/apps/BotAppStepParts'
import { CustomAppStep } from '@/components/bots/apps/BotAppUrlStep'
import type { CatalogStepProps } from '@/components/bots/apps/bot-app-catalog-plugins'
import { changed } from '@/components/bots/bot-tools-revision'
import { Button } from '@/components/ui/button'
import { TradingAccess, TradingEnvironment } from './InvestmentTrading'
import { botTarget, callBotRpc } from '@/lib/bot-hosts'
import { useTranslate } from '@/i18n/use-translate'
import type { BotOwnTool } from '../../../../../shared/bot-tools'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { privateBot } from '../../../../../shared/loupist/private-bot'
import { investmentProfile } from '../../../../../shared/loupist/investment-profiles'
import { INVESTMENT_APPS } from '../../../../../shared/loupist/investment-apps'
import { setupError, AppMark, appLine, hasTradingEnvironment } from './investment-app-presentation'
import { ReadGrants, type GrantSelection } from './ReadGrants'
import { InvestmentFields, fieldsValid, useInvestmentFields, SavedFields } from './InvestmentFields'

type BotSetup = CatalogStepProps & { previous?: BotOwnTool }
type Profile = McpServer & Pick<BotOwnTool, 'managed'>
type ProfileSetup = {
  bot?: undefined
  id: string
  previous?: Profile
  target: RuntimeClientTarget
  onBack?: () => void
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
  const [profile, setProfile] = useState(bot ? props.profile : undefined)
  const [editingProfile, setEditingProfile] = useState(false)
  const reuse = Boolean(profile)
  const priorEnvironment = (profile ?? previous)?.managed?.meta?.environment
  const app = INVESTMENT_APPS.find((entry) => entry.id === id)
  const t = useTranslate()
  const edit = useInvestmentFields(app, bot ? undefined : props.previous)
  const fields = edit.input
  const allowOrders = getRuntimeTargetHostId(target) === LOCAL_EXECUTION_HOST_ID
  const priorOrders = previous?.managed?.meta?.orders === true && !previous.keyMissing
  const [environment, setEnvironment] = useState<'paper' | 'live'>(
    app?.id === 'alpaca' || (app?.paper && priorEnvironment !== 'live') ? 'paper' : 'live'
  )
  const [reviewVersion, setReviewVersion] = useState(0)
  const [grants, setGrants] = useState<GrantSelection>()
  const [orders, setOrders] = useState(
    priorOrders &&
      allowOrders &&
      (!bot ||
        (profile?.managed?.meta?.account === true &&
          priorEnvironment === previous?.managed?.meta?.environment))
  )
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(false)
  const [saved, setSaved] = useState<BotOwnTool | null>(null)
  const mounted = useMountedRef()
  if (!app) {
    return null
  }
  if (editingProfile && profile) {
    return (
      <InvestmentSetup
        id={id}
        previous={profile}
        target={target}
        onClose={onClose}
        onBack={() => setEditingProfile(false)}
        onManage={(updated) => {
          setProfile(updated)
          setEnvironment(updated.managed?.meta?.environment === 'paper' ? 'paper' : 'live')
          setOrders(false)
          setError(null)
          setEditingProfile(false)
        }}
      />
    )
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
  const canRotate = app.orders
    ? edit.keepAccount && (id !== 'toss' || !!edit.keys?.checked)
    : !app.alternate ||
      (id === 'coingecko' ? !fields.COINGECKO_PRO : !!(edit.keys?.checked || fields.EODHD_API_KEY))
  const formApp = { ...app, fields: edit.fields }
  const editing = !bot && previous && !previous.keyMissing && app.fields.length > 0
  const unchanged =
    editing && !edit.changed && priorEnvironment === environment && priorOrders === orders
  const valid = profile
    ? !profile.keyMissing && (!orders || profile.managed?.meta?.account === true)
    : !unchanged && fieldsValid(formApp, fields, orders)
  const save = async (): Promise<void> => {
    try {
      const revision = profile?.managed?.meta?.revision
      const link = profile && {
        profileId: profile.id,
        ...(typeof revision === 'string' && { revision })
      }
      const managedApp = {
        provider: 'investment',
        id,
        fields: profile ? {} : fields,
        options: { environment, orders, ...(link ?? edit.options) },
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
          edit.setValues({})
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
  }
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || !eligible || !valid || (orders && !allowOrders)) {
      return
    }
    setError(null)
    setBusy(true)
    const timer = setTimeout(() => setProgress(true), 200)
    void save().finally(() => {
      clearTimeout(timer)
      setBusy(false)
      setProgress(false)
    })
  }
  return (
    <>
      <BotAppStepHeader onBack={busy ? undefined : onBack} onClose={onClose} />
      <form
        className="scrollbar-sleek min-h-0 overflow-y-auto px-6 pt-1 pb-6 [overflow-wrap:anywhere] [&:lang(ko)]:break-keep"
        aria-busy={busy}
        onSubmit={submit}
      >
        <BotAppStepHeading
          logo={logo}
          title={app.name}
          line={editing ? t('investment.apps.editConnection', 'Edit connection') : line}
        />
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
                !previous.keyMissing &&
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
                  if (app.fields.length) {
                    setEditingProfile(true)
                  } else {
                    onClose()
                    openMcpServersSettings(target)
                  }
                }}
              >
                {app.fields.length
                  ? t('investment.apps.editConnection', 'Edit connection')
                  : t('investment.apps.connections', 'Investment connections')}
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
            <TradingEnvironment
              environment={environment}
              busy={busy}
              onChange={(next) => {
                setGrants(undefined)
                setEnvironment(next)
                setOrders(false)
                setError(null)
              }}
            />
          ) : null}
          {!reuse ? (
            <>
              <SavedFields
                edit={edit}
                onChange={() => {
                  setGrants(undefined)
                  setOrders(false)
                  setError(null)
                }}
              />
              <InvestmentFields
                app={formApp}
                fields={fields}
                orders={orders}
                onField={(key, value) => {
                  if (
                    key === app.alternate?.field ||
                    (key === accountField?.key && !value.trim())
                  ) {
                    setGrants(undefined)
                  }
                  edit.setValues((current) => ({ ...current, [key]: value }))
                  setError(null)
                }}
              />
            </>
          ) : null}
          {hasTradingEnvironment(app) ? (
            <TradingAccess
              environment={environment}
              busy={busy}
              orders={orders}
              allowOrders={allowOrders}
              canConfigureOrders={!!canConfigureOrders}
              onChange={(enabled) => {
                setOrders(enabled)
                setGrants(undefined)
              }}
            />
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
              ? profile
                ? t('bots.apps.mcp.adding', 'Adding {{app}}…', { app: app.name })
                : t('investment.apps.checking', 'Checking connection…')
              : editing || (bot && previous && !previous.keyMissing)
                ? t('settings.bots.tools.details.save', 'Save changes')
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
