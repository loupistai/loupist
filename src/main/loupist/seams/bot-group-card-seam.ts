import type { Bot } from '../../../shared/bot-types'
import { chatPaneKey } from '../../../shared/agent-session/view/structured-agent-session-projection'
import { BOT_GROUP_ROOM_CARD_REFUSAL } from '../../bots/bot-group-session-access'
import { InvalidArgumentError, type RpcContext } from '../../runtime/rpc/core'

// A room renders turns only. Send setup cards to the same private bot's visible Home.
export async function privateCardDestination(
  ctx: RpcContext,
  bot: Bot,
  session: string
): Promise<string> {
  const { marketReader } = await import('../bot-market-read')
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
