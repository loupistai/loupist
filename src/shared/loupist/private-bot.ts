import type { Bot } from '../bot-types'

export function privateBot(bot: Bot) {
  return !bot.paused && hasPrivateBotAudience(bot)
}

export function hasPrivateBotAudience(bot: Bot) {
  return (
    bot.hostId === 'local' &&
    !bot.sharedFrom &&
    !bot.shares?.length &&
    !bot.members.length &&
    !bot.telegramMirror &&
    !bot.slackMirror
  )
}
