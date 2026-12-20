import type { Bot } from '../bot-types'
import { isLoupistInvestmentTemplateId } from '../bots/bot-templates'

export function privateBot(bot: Bot) {
  return !bot.paused && !bot.shares?.length && !bot.members.length && !bot.telegramMirror
}

export function privateInvestmentBot(bot: Bot) {
  return privateBot(bot) && !bot.sharedFrom && isLoupistInvestmentTemplateId(bot.templateId)
}
