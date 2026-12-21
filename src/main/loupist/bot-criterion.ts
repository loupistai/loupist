import { botMemoryDate } from '../../shared/bot-memory-lines'
import { quickAddBotMemoryChange } from '../../shared/bot-memory-quick-add'
import type { Bot } from '../../shared/bot-types'
import type { InvestmentSourceRequest } from '../../shared/rpc-contract/investment-params'
import { botHomeFolder } from '../bots/bot-home'
import type { RpcContext } from '../runtime/rpc/core'
import { requireThat } from './contract'
export async function rememberCriterion(
  ctx: RpcContext,
  saved: Bot,
  request: InvestmentSourceRequest
) {
  if (request.action !== 'source-set' || !request.remember) {
    return
  }
  const criterion = request.remember
  // Selecting a different source retires the previous reader.
  const { marketReader } = await import('./bot-market-read')
  const reader = await marketReader(ctx, request)
  const sessionId = saved.chatSessionId
  requireThat(
    reader &&
      'bot' in reader &&
      sessionId &&
      reader.bot.id === saved.id &&
      reader.bot.createdAt === saved.createdAt &&
      reader.bot.chatSessionId === sessionId &&
      saved.investmentSource &&
      reader.bot.investmentSource?.fingerprint === saved.investmentSource.fingerprint &&
      reader.bot.investmentSource.selectedAt === saved.investmentSource.selectedAt,
    'Source changed. Check the linked project again.'
  )
  const { savedSourceBinding } = await import('./bot-source')
  const source = await savedSourceBinding(ctx.runtime, saved)
  const check = () => requireThat(reader.current() && source?.current(), 'denied')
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
