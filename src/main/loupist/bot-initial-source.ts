import type { Bot } from '../../shared/bot-types'
import type { RpcContext } from '../runtime/rpc/core'
import { initialSourceBinding } from './bot-source'
import { privateInvestmentBot } from '../../shared/loupist/private-bot'

export async function initialBotSource(bot: Bot, ctx: RpcContext) {
  if (
    !bot.projectId ||
    bot.investmentSource ||
    !privateInvestmentBot(bot) ||
    ctx.caller?.kind !== 'desktop' ||
    ctx.plugin ||
    ctx.pairedDeviceId ||
    ctx.orchestrationCaller ||
    (ctx.callerScope && ctx.callerScope.kind !== 'owner')
  ) {
    return bot
  }
  try {
    const binding = await initialSourceBinding(bot, ctx)
    if (!binding) {
      return bot
    }
    return await ctx.runtime.bots.update(bot.id, (live) => {
      if (
        !ctx.runtime.bots.enabled() ||
        !privateInvestmentBot(live) ||
        live.investmentSource ||
        live.createdAt !== bot.createdAt ||
        live.projectId !== bot.projectId ||
        !binding.current()
      ) {
        return null
      }
      return {
        investmentSource: {
          workspace: binding.workspace,
          fingerprint: binding.fingerprint,
          selectedAt: Date.now()
        }
      }
    })
  } catch {
    // The bot already exists. Leave source selection available if the catalog changed.
    console.warn('[Loupist] Could not select a workspace for the new bot.')
    return bot
  }
}
