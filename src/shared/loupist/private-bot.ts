import type { Bot } from '../bot-types'
import { LOUPIST_BOT_TEMPLATES } from '../bots/bot-template-catalog/loupist'

export function privateBot(bot: Bot) {
  return !bot.paused && !bot.shares?.length && !bot.members.length && !bot.telegramMirror
}

export function privateInvestmentBot(bot: Bot) {
  return (
    privateBot(bot) && !bot.sharedFrom && LOUPIST_BOT_TEMPLATES.some((t) => t.id === bot.templateId)
  )
}
