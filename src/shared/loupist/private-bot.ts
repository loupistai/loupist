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
    // Older hosts can still present a bot whose replies were mirrored to Telegram.
    !('telegramMirror' in bot && bot.telegramMirror === true) &&
    !bot.slackMirror
  )
}
