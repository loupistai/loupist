// Which bot a bots.tools.* call is about, and whether its caller may change that bot's tools.
import type { Bot } from '../../../../shared/bot-types'
import type { BotToolsTargetParams } from '../../../../shared/rpc-contract/bots-tools-params'
import { botHomeFolder } from '../../../bots/bot-home'
import { botToolsEpoch } from '../../../bots/bot-tools-revision'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import { InvalidArgumentError, type RpcContext } from '../core'
import { namedOrCallerBot } from './bots-caller-bot'

/** A bot chat can only manage its own tools. An owner's terminal or paired client names the bot. */
export function targetBot(params: BotToolsTargetParams, context: RpcContext): Bot {
  return namedOrCallerBot(params, context, 'tools').bot
}

/** A look-around run only reads, so it changes no tools. */
export function refuseFromLook(params: BotToolsTargetParams, context: RpcContext): void {
  const caller =
    context.pairedDeviceId === undefined
      ? (sessionCallerOf(context.orchestrationCaller)?.sessionId ?? params.callerSessionId)
      : undefined
  if (caller && context.runtime.lookAround.botOfLook(caller)) {
    throw new InvalidArgumentError('Looking around can only read.')
  }
}

/** Runs a write to the bot's tools and tells every window and device once it's saved. */
export async function notifyAfterToolWrite<T>(
  context: RpcContext,
  bot: Bot,
  write: () => Promise<T>
): Promise<T> {
  const folder = botHomeFolder(bot)
  const before = botToolsEpoch(folder)
  try {
    return await write()
  } finally {
    // Not only on success: a saved write can still throw while its old credentials are cleaned up.
    if (botToolsEpoch(folder) !== before) {
      context.runtime.notifyBotsChanged({ botIds: [bot.id], kinds: ['settings'] })
    }
  }
}
