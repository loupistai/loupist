import { chatPaneKey } from '../../shared/agent-session/view/structured-agent-session-projection'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { Bot } from '../../shared/bot-types'
import { InvalidArgumentError, type RpcContext } from '../runtime/rpc/core'
import { runtimeBotGroups } from './bot-group-runtime'

/** True for every non-group session, and for a group member session while it is still a member. */
export function botGroupSessionMembershipCurrent(
  runtime: OrcaRuntimeService,
  sessionId: string
): boolean {
  return (
    !isBotGroupMemberSession(sessionId) ||
    runtimeBotGroups(runtime).store.memberOf(sessionId) !== null
  )
}

/** Any caller, a person or an agent, may operate a group member session while it is still a member. */
export function assertBotGroupSessionAccess(runtime: OrcaRuntimeService, sessionId: string): void {
  if (!botGroupSessionMembershipCurrent(runtime, sessionId)) {
    throw new Error('This bot is no longer a member of the group.')
  }
}

export const BOT_GROUP_ROOM_CARD_REFUSAL =
  "This card can't show in a group room, so none was shown. Ask your owner to request this in your Home chat."

/** A room draws only its members' turns, so a card written into a member's session would never show. */
export function refuseBotGroupRoomCard(sessionId: string): void {
  if (isBotGroupMemberSession(sessionId)) {
    throw new InvalidArgumentError(BOT_GROUP_ROOM_CARD_REFUSAL)
  }
}

// A room renders turns only. Send setup cards to the same private bot's visible Home.
export async function privateCardDestination(ctx: RpcContext, bot: Bot, session: string) {
  const { marketReader } = await import('../loupist/bot-market-read')
  const reader = await marketReader(ctx, { action: 'source-list' })
  if (
    ctx.orchestrationCaller?.kind !== 'peer' &&
    ctx.orchestrationCaller?.sessionId === session &&
    reader &&
    'bot' in reader &&
    reader.direct &&
    reader.bot.id === bot.id &&
    reader.current() &&
    reader.bot.chatSessionId &&
    !ctx.runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(reader.bot.chatSessionId))
  ) {
    return reader.bot.chatSessionId
  }
  throw new InvalidArgumentError(BOT_GROUP_ROOM_CARD_REFUSAL)
}
