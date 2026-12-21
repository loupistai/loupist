import { privateAudience } from './private-audience'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import { runtimeBotGroups } from '../bots/bot-group-runtime'
import { groupOperationTurn, isGroupTurnStopped } from '../bots/bot-group-stopped-turn'
import { turnGroupOperation } from '../bots/bot-group-turn-operation'
import { signalClaimed } from '../../shared/automation-signals'
import { areHostBotsEnabled } from '../bots/bot-team-policy'
import { randomUUID } from 'node:crypto'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { botRuleRequest, type BotRuleView } from '../../shared/loupist/bot-rules'
import { EVENT_ONLY_SCHEDULE } from '../../shared/automation-event-triggers'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import type { Bot } from '../../shared/bot-types'
import type { mainProcessState } from '../startup/main-process-state'
import { requireThat } from './contract'
import { focused } from './desktop-controls'
import { workspaceRoomAccess, type Access } from './workspace-access'
import { chartScope } from './investment-storage'
import { programTarget } from './program-process'
import { boundRule, matchesSignalOrigin, sourceBindings } from './bot-events'
import { createBotDelivery } from './bot-delivery'
import { admitWork } from './updates/drain'
import type { desktopPrograms } from './desktop-programs'
import type { bindChatKnowledge } from './desktop-chat-knowledge'

import { savedSourceBinding, sourceHint, updateBotSource } from './bot-source'
import { privateBot, privateInvestmentBot } from './investment-bot'

export function registerBotRules(
  state: typeof mainProcessState,
  current: () => boolean,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  signal: () => AbortSignal,
  programs: ReturnType<typeof desktopPrograms>,
  knowledge: Pick<ReturnType<typeof bindChatKnowledge>, 'botKnowledge'>
) {
  const { store } = state
  const runtime = state.core.runtime
  requireThat(store && runtime, 'denied')
  const access = (selector: string, sender?: IpcMainInvokeEvent) => {
    const stop = signal()
    return workspaceRoomAccess(
      state,
      selector,
      () => !stop.aborted && current() && (!sender || trusted(sender))
    )
  }
  const channel = 'loupist:botRules'
  const owner = { selector: { kind: 'self' } } as const
  const botKnowledge = async (a: Access, bot: Bot) =>
    knowledge.botKnowledge(a.workspace, folderWorkspaceKey(bot.folderWorkspaceId), a.current)
  const fingerprint = async (a: Access, target: string) => {
    const scope = chartScope(a.project, a.workspace, a.instance, a.cwd)
    const p = (await programs.list(a.workspace, scope)).find((p) => p.id === target)
    if (!a.current() || !p || p.remoteSession || p.recovery === 'unconfirmed') {
      return
    }
    const file = await programTarget(a.cwd, p, true)
    return file.missingScript ? undefined : file.digest
  }
  const dispose = createBotDelivery(state, access, botKnowledge, privateBot, fingerprint)
  ipcMain.handle(channel, (sender, input) =>
    admitWork(async (): Promise<BotRuleView> => {
      requireThat(trusted(sender) && current(), 'denied')
      const req = botRuleRequest.parse(input)
      const bots = () =>
        areHostBotsEnabled(store.getSettings()) ? store.getBots().filter(privateBot) : []
      if (!('selector' in req)) {
        const bot = bots().find((entry) => entry.id === req.botId && privateInvestmentBot(entry))
        const source = bot?.investmentSource
        const stop = signal()
        const valid = () => {
          const live = bots().find((entry) => entry.id === req.botId)
          return !!(
            live &&
            privateInvestmentBot(live) &&
            live.createdAt === bot?.createdAt &&
            live.projectId === bot.projectId &&
            live.investmentSource?.fingerprint === source?.fingerprint &&
            live.investmentSource?.selectedAt === source?.selectedAt &&
            !stop.aborted &&
            current() &&
            trusted(sender)
          )
        }
        if (req.action !== 'reference') {
          requireThat(
            bot && bot.createdAt === req.createdAt && source?.selectedAt === req.selectedAt,
            'stale'
          )
          const result = await updateBotSource(
            req,
            { runtime, signal: stop },
            { bot, current: valid },
            true
          )
          return { bots: [], rules: [], choices: 'choices' in result ? result.choices : undefined }
        }
        const label = bot && source && (await sourceHint(bot))
        if (req.reply) {
          const { session, message, at, url, operation, room } = req.reply
          const host = getStructuredAgentSessionHost()
          requireThat(
            host &&
              bot &&
              source &&
              at >= source.selectedAt &&
              privateAudience(runtime, bot, session),
            'stale'
          )
          const reads = await host.journalReads(session)
          const [row] = await reads.historyItems([message])
          const item = row?.item
          requireThat(
            item &&
              !row.removed &&
              item.observedAt === at &&
              item.body.kind === 'message' &&
              item.body.role === 'assistant' &&
              item.body.blocks.some((block) => block.type === 'text' && block.text.includes(url)),
            'stale'
          )
          if (isBotGroupMemberSession(session)) {
            const groups = runtimeBotGroups(runtime)
            requireThat(
              operation &&
                item.turnScope?.kind === 'turn' &&
                (await turnGroupOperation(groups, session, reads, item.turnScope.turnItemId)) ===
                  operation,
              'stale'
            )
            const found = groupOperationTurn(groups, session, operation)
            requireThat(
              found &&
                found.turn.botId === bot.id &&
                found.message.createdAt >= source.selectedAt &&
                folderWorkspaceKey(groups.store.get(found.message.groupId).folderWorkspaceId) ===
                  room &&
                !isGroupTurnStopped(groups, found.message, found.turn),
              'stale'
            )
          } else {
            requireThat(!operation && !room, 'stale')
          }
          requireThat(privateAudience(runtime, bot, session), 'stale')
        }
        return {
          bots: [],
          rules: [],
          reference:
            valid() && source && label
              ? {
                  workspace: source.workspace,
                  selectedAt: source.selectedAt,
                  name: label
                }
              : undefined
        }
      }
      const source = req.source
      const a = await access(req.selector, sender)
      const { binding, legacy, origin } = sourceBindings(a, source)
      const rules = () =>
        store.listAutomations().flatMap((automation) => {
          const rule = boundRule(automation, binding, legacy)
          return rule && automation.bot ? [{ automation, rule, botId: automation.bot.botId }] : []
        })
      const check = () => {
        requireThat(
          a.current() && state.store === store && state.core.runtime === runtime,
          'denied'
        )
        if (source.kind === 'program' && (req.action === 'create' || req.action === 'enable')) {
          focused()
        }
      }
      const digest =
        source.kind === 'program' && (req.action === 'create' || rules().length)
          ? await fingerprint(a, source.target).catch(() => undefined)
          : undefined
      let createdId: string | undefined
      if (req.action === 'create') {
        check()
        requireThat((source.kind === 'program') === !!req.topic, 'invalid_topic')
        const bot = bots().find((b) => b.id === req.botId)
        requireThat(bot, 'unavailable')
        const available =
          source.kind === 'world' || source.kind === 'lens' ? await botKnowledge(a, bot) : a.current
        if (source.kind === 'program') {
          requireThat(digest, 'unavailable')
        }
        const ready = () => {
          check()
          requireThat(
            available() && bots().some((b) => b.id === bot.id && b.createdAt === bot.createdAt),
            'denied'
          )
        }
        ready()
        const automation = await runtime.createAutomation(
          {
            name: req.name,
            prompt: req.prompt,
            agentId: bot.agent,
            bot: { botId: bot.id, runsIn: 'new', resultsTo: 'chat', letBotReact: false },
            on: [
              {
                id: randomUUID(),
                source: 'loupist',
                event: 'signal',
                binding,
                origin,
                ...(req.topic ? { topic: req.topic, digest } : {}),
                ...(req.once ? { single: true } : {})
              }
            ],
            ...EVENT_ONLY_SCHEDULE,
            enabled: true
          },
          owner,
          ready
        )
        createdId = automation.id
      } else if (req.action !== 'list') {
        check()
        const match = rules().find((r) => r.automation.id === req.id)
        requireThat(match && match.automation.updatedAt === req.updatedAt, 'stale')
        if (req.action === 'remove') {
          await runtime.deleteAutomation(req.id, owner)
        } else {
          if (req.action === 'enable') {
            requireThat(
              match.rule.digest === digest && bots().some((b) => b.id === match.botId),
              'unavailable'
            )
          }
          await runtime.updateAutomation(
            req.id,
            { enabled: req.action === 'enable' },
            { expectedOwner: owner, unchangedSince: match.automation }
          )
        }
      }
      const choices = await Promise.all(
        bots().map(async (bot) => {
          const source =
            privateInvestmentBot(bot) && bot.investmentSource
              ? await savedSourceBinding(runtime, bot).catch(() => undefined)
              : undefined
          return {
            id: bot.id,
            name: bot.name,
            signalOnly:
              !source?.current() ||
              !matchesSignalOrigin(
                { investmentSource: bot.investmentSource, projectId: source.owner.id },
                origin
              )
          }
        })
      )
      requireThat(a.current() && trusted(sender) && current(), 'denied')
      return {
        createdId,
        bots: choices,
        rules: rules().map(({ automation, rule, botId }) => ({
          id: automation.id,
          name: automation.name,
          prompt: automation.prompt,
          botId,
          updatedAt: automation.updatedAt,
          enabled: automation.enabled,
          once: !!rule.single,
          workspaceOnly: rule.binding === legacy,
          consumed: !!(rule.single && signalClaimed(automation)),
          reconnect: source.kind === 'program' && rule.digest !== digest,
          lastRunAt: automation.lastRunAt,
          topic: rule.topic
        }))
      }
    })
  )
  return () => {
    dispose()
    ipcMain.removeHandler(channel)
  }
}
