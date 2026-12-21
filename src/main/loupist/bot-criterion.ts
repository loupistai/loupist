import { botMemoryDate } from '../../shared/bot-memory-lines'
import { quickAddBotMemoryChange } from '../../shared/bot-memory-quick-add'
import type { Bot } from '../../shared/bot-types'
import type { InvestmentSourceRequest } from '../../shared/rpc-contract/investment-params'
import { botHomeFolder } from '../bots/bot-home'
import type { RpcContext } from '../runtime/rpc/core'
import type { MarketReader } from './bot-market-read'
import { requireThat } from './contract'
export async function rememberCriterion(
  ctx: RpcContext,
  saved: Bot,
  request: InvestmentSourceRequest,
  reader: MarketReader & { bot: Bot }
) {
  if (request.action !== 'source-set' || !request.remember) {
    return
  }
  const criterion = request.remember
  const sessionId = saved.chatSessionId
  requireThat(
    sessionId &&
      reader.afterSelection?.(saved) &&
      reader.bot.id === saved.id &&
      reader.bot.createdAt === saved.createdAt &&
      reader.bot.folderWorkspaceId === saved.folderWorkspaceId &&
      reader.bot.chatSessionId === sessionId &&
      saved.investmentSource,
    'Source changed. Check the linked project again.'
  )
  const { savedSourceBinding } = await import('./bot-source')
  const source = await savedSourceBinding(ctx.runtime, saved)
  const check = () => requireThat(reader.afterSelection?.(saved) && source?.current(), 'denied')
  check()
  let stated = false
  try {
    await ctx.runtime.bots.memory.change(
      saved.id,
      botHomeFolder(saved),
      { kind: 'chat', sessionId, source: null },
      (file) => {
        const asked = quickAddBotMemoryChange(file, criterion, botMemoryDate(new Date()))
        stated = asked.stated
        return asked.change
      },
      async () => check(),
      ctx.signal
    )
  } catch {
    check()
    return 'not-saved'
  }
  check()
  return stated ? 'already-saved' : 'saved'
}
