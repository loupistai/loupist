import { useState } from 'react'
import { useMountedRef } from '@/hooks/useMountedRef'
import { AGENT_SESSION_WRITE_NOTICE_COPY } from '../../../../../shared/agent-session/failures/agent-session-write-notice-copy'
import { Button } from '@/components/ui/button'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { createBot } from '@/lib/bot-catalog'
import { callBotRpc } from '@/lib/bot-hosts'
import { callBotGroupRpc } from '@/lib/bot-group-rpc'
import { refreshBotHostGroups } from '@/lib/bot-group-list'
import { openCreatedBotGroup } from '../create/bot-create-open'
import { botErrorMessage } from '../bot-presentation'
import { useNewBotAgentMenu } from '../use-bot-agent-choices'
import { useBotAgentSetup } from '../use-bot-agent-setup'
import { BotTemplateMascot } from './BotTemplateMascot'
import { marketLabel, TemplateSourcesError } from './TemplateSources'
import { useTemplateMarket } from './use-template-sources'
import type { Project } from '../../../../../shared/project/project-types'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotGroup } from '../../../../../shared/bots/bot-group'
import {
  LOUPIST_STARTER_DESKS,
  ensureStarterDesk,
  type StarterDesk
} from '../../../../../shared/bots/bot-template-catalog/loupist-desks'
import { botTemplate } from '../../../../../shared/bots/bot-templates'
import { botTemplateWord } from '../../../../../shared/bots/bot-template-text'
import { freeBotName } from '../../../../../shared/bots/bot-template-view'
import { proposalCreateParams, templateProposal } from '../../../../../shared/bots/bot-proposal'
import { resolveTemplateConnectors } from '../../../../../shared/bots/bot-template-connectors'

const host = { hostId: 'local' as const }
function words(desk: StarterDesk, t: Translate) {
  return {
    name: t(`bots.desk.${desk.id}Name`, desk.name),
    line: t(`bots.desk.${desk.id}Line`, desk.line)
  }
}

export function BotStarterDesksStrip({
  project,
  onClose
}: {
  project?: Project
  onClose: () => void
}) {
  const t = useTranslate()
  const mounted = useMountedRef()
  const [picked, pick] = useState<StarterDesk>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const market = useTemplateMarket('local', project?.id, !!picked)
  const menu = useNewBotAgentMenu('local', !!picked)
  const { setup } = useBotAgentSetup(menu, 'local')

  async function make(desk: StarterDesk, projectId: string) {
    if (busy) {
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const group = await navigator.locks.request('loupist-starter-desks', () =>
        ensureStarterDesk(desk, projectId, {
          list: async () => (await callBotRpc<{ bots: Bot[] }>(host, 'bots.list')).bots,
          groups: async () =>
            (await callBotRpc<{ groups: BotGroup[] }>(host, 'bots.groups.list', {})).groups,
          create: (template, taken) => {
            const name = botTemplateWord(template, 'name', t)
            const connectorIds = resolveTemplateConnectors(template, market.servers, market.scope)
              .filter((row) => row.checked && row.tier !== 2)
              .map((row) => row.app.id)
            const proposal = templateProposal(template, { name: freeBotName(name, taken) })
            return createBot('local', {
              ...proposalCreateParams(proposal, setup.agent, {
                templatePackages: true,
                templateNameShown: name,
                connectorIds
              }),
              ...setup,
              projectId
            })
          },
          room: async (botIds, taken) =>
            (
              await callBotGroupRpc<{ group: BotGroup }>(host, 'bots.groups.create', {
                name: freeBotName(words(desk, t).name, taken),
                botIds
              })
            ).group
        })
      )
      await refreshBotHostGroups('local')
      if (mounted.current) {
        onClose()
        openCreatedBotGroup(group)
      }
    } catch (cause) {
      setError(cause)
      setBusy(false)
    }
  }

  return (
    <section className="px-6 pb-2">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">
        {t('bots.desk.title', 'Starter desks')}
      </h2>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-2 pb-1">
        {LOUPIST_STARTER_DESKS.map((desk) => {
          const { name, line } = words(desk, t)
          return (
            <Button
              key={desk.id}
              variant={picked === desk ? 'secondary' : 'outline'}
              disabled={busy}
              aria-pressed={picked === desk}
              onClick={() => {
                pick(desk === picked ? undefined : desk)
                setError(undefined)
              }}
              className="h-auto min-w-0 items-start justify-start text-left whitespace-normal"
            >
              <span className="flex min-w-0 flex-col gap-1 py-1 wrap-anywhere break-keep">
                <span className="flex items-center pl-1.5">
                  {desk.templateIds.map((id) => (
                    <BotTemplateMascot
                      key={id}
                      template={botTemplate(id)!}
                      className="-ml-1.5 size-6 rounded-md ring-2 ring-popover"
                    />
                  ))}
                  <span className="ml-2 text-2xs text-muted-foreground">
                    {t('bots.desk.count', '{{number}} bots', { number: desk.templateIds.length })}
                  </span>
                </span>
                <span className="text-sm">{name}</span>
                <span className="text-xs font-normal text-muted-foreground">{line}</span>
              </span>
            </Button>
          )
        })}
      </div>
      {picked && (
        <div className="mt-2 space-y-2 rounded-lg border border-border p-3 text-xs">
          <div className="flex flex-wrap gap-2">
            {picked.templateIds.map((id) => {
              const template = botTemplate(id)!
              return (
                <span key={id} className="inline-flex items-center gap-1">
                  <BotTemplateMascot template={template} className="size-4 rounded" />
                  {botTemplateWord(template, 'name', t)}
                </span>
              )
            })}
          </div>
          {project ? (
            <p className="text-muted-foreground">
              {project.displayName} · {market.ready && <>{marketLabel(market.scope, t)} · </>}
              {t('bots.desk.reuse', 'Reuses existing private bots. No broker connections added.')}
            </p>
          ) : (
            <p>{t('bots.desk.project', 'Open a local project to create a desk.')}</p>
          )}
          {project && menu.model.state === 'settled' && !menu.choices.length && (
            <p className="text-muted-foreground">
              {t(
                'bots.new.validation.noAgentsAvailable',
                'Set up a chat agent in Settings → Agents, or sign in under Settings → Accounts.'
              )}
            </p>
          )}
          {market.error && <TemplateSourcesError error={market.error} retry={market.retry} />}
          {error !== undefined && (
            <p role="alert" className="text-destructive">
              {error instanceof Error &&
              error.message === AGENT_SESSION_WRITE_NOTICE_COPY.cannotRunHere
                ? t(
                    'components.native-chat.writeNotice.cannotRunHere',
                    AGENT_SESSION_WRITE_NOTICE_COPY.cannotRunHere
                  )
                : botErrorMessage(error)}
            </p>
          )}
          <Button
            size="sm"
            disabled={busy || !project || !market.ready || !menu.choices.length}
            onClick={() => project && void make(picked, project.id)}
          >
            {busy
              ? t('bots.desk.creating', 'Setting up the team…')
              : t('bots.desk.create', 'Create team & shared room')}
          </Button>
        </div>
      )}
    </section>
  )
}
