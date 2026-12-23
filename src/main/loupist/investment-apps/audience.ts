import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import { isBotGroupMemberSession } from '../../../shared/bots/bot-group'
import { privateBot } from '../../../shared/loupist/private-bot'
import { botOfSession } from '../../bots/bot-session-tabs'
import { MCP_HOST_LIST_RELAY_OWNER } from '../../bots/tool-relay/bot-tool-relay-grants'
import { localRecipient, privateAudience } from '../../runtime/rpc/callers/local-owner-audience'
import type { mainProcessState } from '../../startup/main-process-state'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'

export type AudienceDecision =
  | 'allowed'
  | 'inactive-profile'
  | 'nonlocal-session'
  | 'external-recipient'
  | 'nonowner-tab'
  | 'wrong-bot'
  | 'nonprivate-bot'
  | 'nonprivate-group'
  | 'inheritance-off'

export type InvestmentAudience = (
  id: string,
  session?: string,
  inherited?: boolean
) => AudienceDecision

// A relay grant belongs to a session, including its queued messages, resumes and automation runs.
export function investmentAudience(
  state: typeof mainProcessState,
  current: () => boolean
): InvestmentAudience {
  return (id, session, inherited) => {
    const runtime = state.core.runtime
    if (!runtime || !current()) {
      return 'inactive-profile'
    }
    const bots = runtime.bots
    if (!session) {
      const bot = bots.enabled() && bots.list().find((b) => b.id === id)
      return bot && privateBot(bot) ? 'allowed' : 'nonprivate-bot'
    }
    const row = getStructuredAgentSessionHost()?.deps.store.getConversation(session)
    if (row?.location.executionHostId !== LOCAL_EXECUTION_HOST_ID) {
      return 'nonlocal-session'
    }
    if (!localRecipient(runtime, session)) {
      return 'external-recipient'
    }
    if (runtime.chatTabPersonOf(session) !== 'owner') {
      return 'nonowner-tab'
    }
    const bot = bots.enabled() && botOfSession(bots, session)
    if (!bot) {
      return id === MCP_HOST_LIST_RELAY_OWNER && !isBotGroupMemberSession(session)
        ? 'allowed'
        : 'wrong-bot'
    }
    if (bot.id !== id) {
      return 'wrong-bot'
    }
    if (!privateBot(bot)) {
      return 'nonprivate-bot'
    }
    if (isBotGroupMemberSession(session) && !privateAudience(runtime, bot, session)) {
      return 'nonprivate-group'
    }
    return inherited && !bot.hostMcpServers ? 'inheritance-off' : 'allowed'
  }
}
