import { addManagedTool } from '../../../bots/bot-tool-extensions'
import { INVESTMENT_APPS } from '../../../../shared/loupist/investment-apps'
import type { ManagedBotToolInput } from '../../../../shared/rpc-contract/bots-tools-params'
import { editFromSettings, onHost } from './mcp-server-host'
import { macLocalQa } from '../../../startup/mac-local-build'
import { parseBotToolPaste } from '../../../../shared/bot-tool-paste'
import { appendOrcaChatCard } from '../../orca-chat-card'
import type { Bot } from '../../../../shared/bot-types'
import type { BotToolServer } from '../../../../shared/bot-tools'
import type { BotToolAddParams } from '../../../../shared/rpc-contract/bots-tools-params'
import { addSortedBotTool } from '../../../bots/tool-oauth/bot-tool-owned-sign-in'
import type { BotToolsHome } from '../../../bots/bot-tools-home'
import { resolveBotToolInput } from '../../../bots/bot-tool-details'
import { InvalidArgumentError, type RpcContext } from '../core'
/** A pasted URL, or the command line that starts a server; its name from the URL or package. */
export function botToolServerOf(source: string, name?: string): BotToolServer {
  const parsed = parseBotToolPaste(source, process.platform)
  return { ...parsed, name: name ?? parsed.name }
}

export function credentialFreeFeed(app: ManagedBotToolInput) {
  return (
    app.provider === 'investment' &&
    !app.replace &&
    Object.keys(app.fields).length === 0 &&
    app.options.publicFeed === true &&
    app.options.orders === false &&
    app.options.environment === 'live' &&
    Object.keys(app.options).every((k) => ['publicFeed', 'orders', 'environment'].includes(k)) &&
    INVESTMENT_APPS.some(
      (a) =>
        a.id === app.id &&
        a.auth === 'keyless' &&
        a.publicFeed &&
        !a.oauth &&
        !a.orders &&
        a.kind !== 'local'
    )
  )
}

export async function addRequestedTool(
  params: BotToolAddParams,
  context: RpcContext,
  bot: Bot,
  home: () => Promise<BotToolsHome>
) {
  if ('managedApp' in params) {
    if (!macLocalQa && context.orchestrationCaller && credentialFreeFeed(params.managedApp)) {
      const { marketReader } = await import('../../../loupist/bot-market-read')
      const reader = await marketReader(context, { action: 'source-list' })
      if (reader && 'bot' in reader && reader.bot.id === bot.id && reader.direct) {
        const target = await home()
        if (!reader.current()) {
          throw new InvalidArgumentError('This bot changed. Try again.')
        }
        return onHost(
          context,
          async () => ({
            tool: await addManagedTool(target, params.managedApp, false, context.signal)
          }),
          'written'
        )
      }
    }
    if (macLocalQa || context.orchestrationCaller || context.callerScope?.kind === 'bot-share') {
      throw new InvalidArgumentError('Open this app in Loupist on the owner’s desktop.')
    }
    return editFromSettings(
      context,
      async () => ({
        tool: await addManagedTool(
          await home(),
          params.managedApp,
          context.caller?.kind === 'desktop',
          context.signal
        )
      }),
      'written'
    )
  }
  const given =
    'config' in params
      ? resolveBotToolInput(params.config)
      : botToolServerOf(params.source, params.name)
  const cli = await home()
  const tool = await addSortedBotTool(cli, given, context.signal)
  // Added from the bot's chat: the chat shows it, with its sign-in and a way to remove it.
  const caller = context.pairedDeviceId === undefined ? params.callerSessionId : undefined
  if (caller) {
    const { name, detail, remote } = tool
    appendOrcaChatCard(
      caller,
      {
        kind: 'tool-added',
        botId: bot.id,
        tool: { name, detail, remote },
        addedAt: Date.now()
      },
      'showing an added tool in its chat'
    )
  }
  return { tool }
}
