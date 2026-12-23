import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import { mcpServerWorkspaceKeyOf } from '../../../shared/mcp-servers/mcp-servers'
import { resolveBotMcpWorkspaceKey } from '../../bots/bot-project-session-context'
import { MCP_HOST_LIST_RELAY_OWNER } from '../../bots/tool-relay/bot-tool-relay-grants'
import { localRecipient } from '../../runtime/rpc/callers/local-owner-audience'
import { currentOwnerTurn } from './orders'
import { botOfSession } from '../../bots/bot-session-tabs'
import { readBotTurn } from '../../runtime/rpc/methods/orchestration/messaging/bot-turn-read'
import { turnActsForOwner } from '../../bots/bot-request-asker'
import type { mainProcessState } from '../../startup/main-process-state'
import type { Bot } from '../../../shared/bot-types'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { isBotGroupMemberSession } from '../../../shared/bots/bot-group'
import { privateBot } from '../../../shared/loupist/private-bot'
import { isRootTurnRecord } from '../../bots/bot-turn-messages'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  runningAutomationRun,
  automationPlace
} from '../../runtime/rpc/methods/orchestration/messaging/bot-automation-place'
import { matchesSignalOrigin } from '../bot-events'
import { isSignalTrigger } from '../../../shared/automation-signals'

export function privateRecipient(bot: Bot, session?: string) {
  return privateBot(bot) && (!session || !isBotGroupMemberSession(session))
}

export function privateAutomation(
  runtime: OrcaRuntimeService,
  bot: Bot,
  session: string,
  runId?: string
) {
  const run = runningAutomationRun(runtime, session)
  if (
    !runId ||
    !run ||
    run.id !== runId ||
    automationPlace(runtime, session, undefined, null) ||
    (run.event && run.event.source !== 'loupist') ||
    (run.trigger === 'event' && !run.event)
  ) {
    return false
  }
  const automation = runtime
    .requireStore()
    .listAutomations?.()
    .find((a) => a.id === run.automationId)
  const target = automation?.bot
  if (
    !target ||
    target.botId !== bot.id ||
    target.home ||
    target.chat?.toConversation ||
    (target.resultsTo !== 'chat' && target.resultsTo !== 'none')
  ) {
    return false
  }
  const trigger = automation?.on?.[0]
  if (run.event) {
    return (
      !!trigger &&
      isSignalTrigger(trigger) &&
      trigger.id === run.event.triggerId &&
      !!bot.investmentSource &&
      run.createdAt >= bot.investmentSource.selectedAt &&
      matchesSignalOrigin(bot, trigger.origin)
    )
  }
  return run.trigger === 'manual' || run.trigger === 'scheduled'
}

export function investmentAudience(state: typeof mainProcessState, current: () => boolean) {
  return async (
    id: string,
    session: string | undefined,
    calling: boolean,
    workspaceKey?: string | null
  ) => {
    const runtime = state.core.runtime
    if (!runtime || !current()) {
      return
    }
    if (!session) {
      const bot = runtime.bots.enabled() && runtime.bots.list().find((b) => b.id === id)
      return !calling && bot && privateRecipient(bot) ? id : undefined
    }
    const owner = () =>
      current() &&
      state.core.runtime === runtime &&
      localRecipient(runtime, session) &&
      runtime.chatTabPersonOf(session) === 'owner' &&
      getStructuredAgentSessionHost()?.deps.store.getConversation(session)?.location
        .executionHostId === LOCAL_EXECUTION_HOST_ID
    if (id === MCP_HOST_LIST_RELAY_OWNER) {
      const row = getStructuredAgentSessionHost()?.deps.store.getConversation(session)
      if (
        !row ||
        !owner() ||
        isBotGroupMemberSession(session) ||
        mcpServerWorkspaceKeyOf(row.location.workspaceId) !== workspaceKey ||
        (runtime.bots.enabled() && botOfSession(runtime.bots, session))
      ) {
        return
      }
      if (!calling) {
        return session
      }
      const turn = await currentOwnerTurn(session)
      return turn && owner() ? turn : undefined
    }
    const local = () => {
      const bot = runtime.bots.enabled() && botOfSession(runtime.bots, session)
      return bot &&
        bot.id === id &&
        privateRecipient(bot, session) &&
        owner() &&
        (workspaceKey === undefined ||
          (bot.hostMcpServers && resolveBotMcpWorkspaceKey(bot, runtime) === workspaceKey))
        ? bot
        : undefined
    }
    const bot = local()
    if (!bot || !calling) {
      return bot && session
    }
    const { turn, conversation } = await readBotTurn(runtime, runtime.getOrchestrationDb(), session)
    if (
      conversation ||
      !turnActsForOwner(turn) ||
      turn.readBack ||
      turn.wokenAt ||
      turn.actingOnRequestId ||
      !turn.turnItemId ||
      (!turn.automationRun && !turn.typedByOwner)
    ) {
      return
    }
    const reads = await getStructuredAgentSessionHost()?.journalReads(session)
    const page = await reads?.operationWindow({ latestTurns: 1, turnShape: true })
    const newest = page?.snapshot.items.findLast(isRootTurnRecord)
    const live = local()
    if (
      !live ||
      live.createdAt !== bot.createdAt ||
      newest?.itemId !== turn.turnItemId ||
      newest.body.kind !== 'turn' ||
      newest.body.state !== 'running' ||
      (turn.automationRun && !privateAutomation(runtime, live, session, turn.privateRunId))
    ) {
      return
    }
    return newest.itemId
  }
}
