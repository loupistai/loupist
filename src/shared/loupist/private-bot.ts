import type { Bot } from '../bot-types'

export function privateBot(bot: Bot) {
  return (
    bot.hostId === 'local' &&
    !bot.paused &&
    !bot.sharedFrom &&
    !bot.shares?.length &&
    !bot.members.length &&
    !bot.telegramMirror &&
    !bot.slackMirror
  )
}
