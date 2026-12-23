import React, { useState } from 'react'
import { toast } from 'sonner'
import { isPairedWebClientWindow } from '@/app-shell/chrome/desktop-window-chrome'
import { useSharedBotHostOf } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import { useConfirmationDialog } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { BotConnectorRowFrame } from '@/components/bots/BotConnectorRow'
import { ConnectorPageBrowserPicker } from '@/components/bots/ConnectorPageBrowserPicker'
import { BotToolFinishSignIn } from '@/components/bots/BotToolFinishSignIn'
import { useBotToolSignInAction } from '@/components/bots/bot-tool-sign-in-action'
import { botToolErrorMessage, removeBotTool } from '@/components/bots/bot-tools-client'
import type { BotToolApp } from '@/components/bots/apps/bot-tool-apps'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '../../../../../shared/bot-types'
import { privateBot } from '../../../../../shared/loupist/private-bot'
import { investmentProblems } from '../../../../../shared/loupist/investment-problems'
import {
  AppMark,
  describeOwnTool,
  investmentAppOf,
  investmentReadError
} from './investment-app-presentation'
import { InvestmentStep } from './InvestmentStep'

export function InvestmentToolRow({
  bot,
  entry,
  defaultOpen
}: {
  bot: Bot
  entry: BotToolApp
  defaultOpen?: boolean
}): React.JSX.Element {
  const { tool, problem } = entry
  const t = useTranslate()
  const [setup, setSetup] = useState(false)
  const [busy, setBusy] = useState(false)
  const confirm = useConfirmationDialog()
  const app = investmentAppOf(tool)
  const canManage = !useSharedBotHostOf(bot.hostId) && !isPairedWebClientWindow()
  const close = () => setSetup(false)
  const details = describeOwnTool(tool, t)
  const name = details?.name ?? tool.name
  const signIn = useBotToolSignInAction(bot, tool, problem)
  const action = tool.signIn && signIn.action
  const eligible = privateBot({ ...bot, hostId: 'local' })
  const issue = Object.entries(investmentProblems).find(
    ([, detail]) => detail === problem?.detail
  )?.[0]
  const missing =
    !eligible || issue === 'audience'
      ? t('investment.apps.private', 'Requires an active private bot without mirrors.')
      : issue === 'expired'
        ? t('investment.apps.expired', 'Session expired. Start a new chat.')
        : issue && issue !== 'profile'
          ? t('investment.apps.readFailed', 'Last request failed')
          : tool.keyMissing || issue === 'profile'
            ? t('bots.toolApp.keyMissing', 'Saved key is missing')
            : problem?.kind === 'failed'
              ? t('bots.toolApp.wontStart', 'Won’t start')
              : problem?.kind === 'unconfirmed' && problem.detail
                ? t('bots.toolApp.unconfirmed', 'Not confirmed')
                : null
  const reconnect = {
    label: t('investment.apps.reconnect', 'Reconnect'),
    onClick: () => setSetup(true),
    disabled: busy
  }
  const remove = async (): Promise<void> => {
    if (
      await confirm({
        title: t('bots.toolApp.removeTitle', 'Remove {{app}}?', { app: name }),
        description: t(
          'investment.apps.unlink',
          '{{bot}} loses access. The saved connection remains available for other bots and projects.',
          { bot: bot.name }
        ),
        confirmLabel: t('bots.toolApp.remove', 'Remove'),
        surface: 'security',
        confirmVariant: 'destructive'
      })
    ) {
      setBusy(true)
      void removeBotTool(bot, tool.name)
        .catch((error: unknown) => toast.error(botToolErrorMessage(error)))
        .finally(() => setBusy(false))
    }
  }
  return (
    <>
      <BotConnectorRowFrame
        icon={null}
        logo={app ? <AppMark app={app} size="md" /> : null}
        name={name}
        description={
          details?.badge || missing ? (
            <span className="flex flex-wrap items-center gap-1">
              {details?.badge}
              {missing ? <Badge variant="warning">{missing}</Badge> : signIn.line}
            </span>
          ) : (
            (signIn.line ?? details?.line)
          )
        }
        wrapDescription
        status={null}
        defaultOpen={defaultOpen || signIn.started}
        checking={!tool.keyMissing && problem?.kind === 'unconfirmed' && !problem.detail}
        fix={
          !canManage
            ? null
            : action
              ? action.choices
                ? null
                : {
                    label: action.label,
                    onClick: () => action.run(),
                    disabled: busy || action.busy,
                    opensRow: true
                  }
              : app && eligible && (tool.keyMissing || issue === 'profile' || issue === 'AUTH')
                ? reconnect
                : null
        }
        trailing={
          canManage && action?.choices ? (
            <ConnectorPageBrowserPicker
              bot={bot}
              service={name}
              label={action.label}
              choices={action.choices}
              onChoose={action.run}
              size="xs"
              className="relative w-auto"
              disabled={busy || action.busy}
            />
          ) : null
        }
        actions={
          canManage
            ? {
                update: app && eligible ? reconnect : null,
                remove: {
                  label: t('bots.toolApp.removeNamed', 'Remove {{app}}', { app: name }),
                  onSelect: () => void remove(),
                  disabled: busy
                }
              }
            : undefined
        }
      >
        <div className="mt-2 space-y-2 text-xs text-muted-foreground">
          {eligible && missing && issue && issue !== 'audience' && issue !== 'expired' ? (
            <p>{investmentReadError(issue, t)}</p>
          ) : null}
          {details?.line && (missing || details.badge || signIn.line) ? (
            <p>{details.line}</p>
          ) : null}
          {canManage && app && !missing ? (
            <Button size="xs" variant="outline" onClick={reconnect.onClick} disabled={busy}>
              {reconnect.label}
            </Button>
          ) : null}
          {signIn.pasteBack ? <BotToolFinishSignIn bot={bot} name={tool.name} openAgain /> : null}
        </div>
      </BotConnectorRowFrame>
      {app && canManage && setup ? (
        <Dialog open onOpenChange={(open) => setSetup(open)}>
          <DialogContent
            size="flush"
            surface="security"
            showCloseButton={false}
            aria-describedby={undefined}
            className="flex max-h-[calc(100vh-4rem)] flex-col overflow-hidden sm:max-w-115"
          >
            <DialogTitle className="sr-only">{name}</DialogTitle>
            <InvestmentStep
              bot={bot}
              id={app.id}
              previous={tool}
              onClose={close}
              onManage={close}
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}
