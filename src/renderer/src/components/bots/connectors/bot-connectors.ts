import product from '../../../../../shared/app-lifecycle/identity/loupist-product.json'
import { useBotHostConnectorStatus } from '@/lib/bot-catalog'
import { botEventRelayUnavailable } from '../../../../../shared/bots/bot-event-relay'
import { botHostHas, useBotHostHas } from '@/lib/bot-host-status'
import { BOTS_CONNECTORS_RUNTIME_CAPABILITY } from '../../../../../shared/bot-runtime-capabilities'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { ComponentType } from 'react'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { BotWhoCanAskService } from '../access/BotWhoCanAskList'
import { useSyncExternalStore } from 'react'
import {
  readLocalRuntimeCapabilitiesOrUnknown,
  subscribeLocalRuntimeCapabilityObservation
} from '@/runtime/hosts/capabilities/local-runtime-capabilities'
import { IMESSAGE_HOST_CAPABILITY } from '../../../../../shared/connector-imessage-contract'
import { MessageCircle, Webhook } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { useBotDiscord } from '@/lib/bot-discord-state'
import { useBotGitHub } from '@/lib/bot-github-state'
import { useBotLark } from '@/lib/bot-lark-state'
import { useBotLinear } from '@/lib/bot-linear-state'
import { imessageState } from '@/lib/bot-imessage-state'
import { useBotTelegram } from '@/lib/bot-telegram-state'
import {
  botDiscordServers,
  botLarkApps,
  botLinearWorkspaces,
  botSlackApps,
  botTelegramBots,
  type Bot
} from '../../../../../shared/bot-types'
import { localConnectorStartupError } from './bot-connector-status'
import { DiscordIcon } from '../../icons/DiscordIcon'
import { GitHubIcon } from '../../icons/GitHubIcon'
import { GoogleIcon } from '../../icons/GoogleIcon'
import { LarkIcon } from '../../icons/LarkIcon'
import { LinearIcon } from '../../icons/LinearIcon'
import { SlackIcon } from '../../icons/SlackIcon'
import { TelegramIcon } from '../../icons/TelegramIcon'
import { useWebhooksConnector } from '../webhooks/use-webhooks-connector'

export type BotConnector = {
  id:
    | 'imessage'
    | 'slack'
    | 'discord'
    | 'telegram'
    | 'lark'
    | 'google'
    | 'linear'
    | 'github'
    | 'webhooks'
  label: string
  Icon: ComponentType<{ className?: string }>
  /** Host readiness can further narrow the connectors supported by this build. */
  available: boolean
  /** link: an account the connector list links. chat: set up by asking the bot in its Chat. */
  add: 'link' | 'chat'
}

/** Where people can reach a bot, in the order every connector list shows them. */
export const BOT_CONNECTORS: readonly BotConnector[] = [
  { id: 'slack', label: 'Slack', Icon: SlackIcon, available: true, add: 'link' },
  { id: 'discord', label: 'Discord', Icon: DiscordIcon, available: true, add: 'link' },
  {
    id: 'telegram',
    get label() {
      return translate('bots.telegram.serviceName', 'Telegram')
    },
    Icon: TelegramIcon,
    available: true,
    add: 'link'
  },
  {
    id: 'lark',
    get label() {
      return translate('bots.lark.service.combined', 'Feishu / Lark')
    },
    Icon: LarkIcon,
    available: true,
    add: 'link'
  },
  { id: 'google', label: 'Google', Icon: GoogleIcon, available: true, add: 'link' },
  { id: 'linear', label: 'Linear', Icon: LinearIcon, available: true, add: 'link' },
  { id: 'github', label: 'GitHub', Icon: GitHubIcon, available: true, add: 'link' },
  {
    id: 'webhooks',
    get label() {
      return translate('bots.webhooks.name', 'Webhooks')
    },
    Icon: Webhook,
    available: true,
    add: 'chat'
  }
]

/** The connectors that link an account, for lists of linked accounts across bots. */
export const ACCOUNT_CONNECTORS = BOT_CONNECTORS.filter(
  (connector) => connector.add === 'link' && !botEventRelayUnavailable(connector.id)
)

/** A paired host advertises its own relay status, even when it needs sign-in. */
export function useBotEventRelayConfigured(hostId: ExecutionHostId): boolean {
  const status = useBotHostConnectorStatus(hostId)
  return (
    product.hostedServicesEnabled && (hostId === LOCAL_EXECUTION_HOST_ID || status !== undefined)
  )
}

export function botRelaySetupReason(hostId: ExecutionHostId, t: Translate): string {
  return hostId === LOCAL_EXECUTION_HOST_ID
    ? t('bots.apps.hostRelayUnavailable', 'Event relay unavailable on this host')
    : t('bots.apps.hostRelayUnknown', 'Event relay status unknown on this host')
}

export function useConnectorPeople(
  bot: Bot,
  people: BotWhoCanAskService
): {
  unavailable: boolean
  service: BotWhoCanAskService
} {
  const t = useTranslate()
  const relayConfigured = useBotEventRelayConfigured(bot.hostId)
  const unavailable = botEventRelayUnavailable(people.kind, relayConfigured)
  return {
    unavailable,
    service: unavailable
      ? {
          ...people,
          accessRequests: undefined,
          outsiders: null,
          notYet: botRelaySetupReason(bot.hostId, t)
        }
      : people
  }
}

export function useBotConnectorAvailability(hostId: ExecutionHostId): {
  available: (connector: BotConnector) => boolean
  relayConfigured: boolean
} {
  const relayConfigured = useBotEventRelayConfigured(hostId)
  const linear = useBotLinear(hostId, relayConfigured)
  const github = useBotGitHub(hostId, relayConfigured)
  const discord = useBotDiscord(hostId, relayConfigured)
  const telegram = useBotTelegram(hostId)
  const lark = useBotLark(hostId)
  const cloudOn = {
    linear: cloudHasIt(linear.status),
    github: cloudHasIt(github.status),
    // A teammate on a shared bot, or a blocked account, can't set Discord up.
    discord: cloudHasIt(discord.status) && (discord.status !== 'ready' || discord.discord.allowed),
    telegram: localConnectorAvailable(telegram),
    lark: localConnectorAvailable(lark)
  }
  const available = (connector: BotConnector): boolean =>
    !botEventRelayUnavailable(connector.id, relayConfigured) &&
    connector.available &&
    connector.add === 'link' &&
    (connector.id === 'linear' ||
    connector.id === 'github' ||
    connector.id === 'discord' ||
    connector.id === 'telegram' ||
    connector.id === 'lark'
      ? cloudOn[connector.id]
      : true)
  return { available, relayConfigured }
}

/** The same test the bot's Connectors settings use, for connectors a bot's own record shows. */
export function connectorAdded(
  bot: Bot,
  id: BotConnector['id'],
  linkedId = imessageState.read(bot.hostId)?.botId ?? null
): boolean {
  return (
    (id === 'imessage' && linkedId === bot.id) ||
    (id === 'slack' && botSlackApps(bot).length > 0) ||
    (id === 'discord' && botDiscordServers(bot).length > 0) ||
    (id === 'telegram' && botTelegramBots(bot).length > 0) ||
    (id === 'lark' && botLarkApps(bot).length > 0) ||
    (id === 'linear' && botLinearWorkspaces(bot).length > 0) ||
    (id === 'github' && bot.github !== null) ||
    (id === 'google' && bot.google === true)
  )
}

/** A computer's line for a connector whose links live on its bots. */
export function botsLinkSummary(bots: readonly Bot[], id: 'discord' | 'telegram' | 'lark'): string {
  return bots.some((bot) => connectorAdded(bot, id))
    ? translate('settings.bots.slackConnected', 'Connected')
    : id === 'discord'
      ? translate('settings.bots.noDiscordBots', 'No bots on Discord yet')
      : id === 'telegram'
        ? translate('settings.bots.noTelegramBots', 'No bots on Telegram yet')
        : translate('settings.bots.noLarkBots', 'No bots on Feishu / Lark yet')
}

/**
 * One bot's connectors: which can be added and which it has. Webhooks count once the bot's host
 * answers with its hooks; until then, or with webhooks off, they're not offered.
 */
export function useBotConnectorState(bot: Bot): {
  catalog: readonly BotConnector[]
  relayConfigured: boolean
  available: (connector: BotConnector) => boolean
  added: (connector: BotConnector) => boolean
} {
  const { available: accountAvailable, relayConfigured } = useBotConnectorAvailability(bot.hostId)
  const t = useTranslate()
  const supported = useIMessageSupported(bot.hostId)
  const linkedId = imessageState.useView(bot.hostId, supported)?.botId ?? null
  const catalog: readonly BotConnector[] = supported
    ? [
        ...BOT_CONNECTORS,
        {
          id: 'imessage',
          label: t('bots.imessage.name', 'iMessage'),
          Icon: MessageCircle,
          available: true,
          add: 'link'
        }
      ]
    : BOT_CONNECTORS
  const webhooks = useWebhooksConnector(bot)
  const setUpHere = useBotHostHas(bot.hostId, BOTS_CONNECTORS_RUNTIME_CAPABILITY)
  const added = (connector: BotConnector): boolean =>
    connector.id === 'webhooks'
      ? webhooks === 'added'
      : connectorAdded(bot, connector.id, supported ? linkedId : null)
  const available = (connector: BotConnector): boolean =>
    connector.id === 'webhooks'
      ? relayConfigured && webhooks !== null
      : accountAvailable(connector) && (setUpHere || connector.id === 'google')
  return {
    catalog: catalog.filter(
      (connector) =>
        !botEventRelayUnavailable(connector.id) && (added(connector) || available(connector))
    ),
    relayConfigured,
    available,
    added
  }
}

function cloudHasIt(status: 'loading' | 'off' | 'ready' | 'failed'): boolean {
  return status === 'ready' || status === 'failed'
}

export function localConnectorAvailable(view: { status: string; error?: string }): boolean {
  return view.status === 'ready' || localConnectorStartupError(view) !== undefined
}

/** The action that adds access to a connected account connector, on its chat card and its row: GitHub's
 *  install page adds repositories or organizations, Slack and Linear another workspace. */
export function connectorAddAccessLabel(id: 'slack' | 'linear' | 'github' | 'discord'): string {
  if (id === 'github') {
    return translate('bots.connectors.addGitHubAccess', 'Add repositories or organizations')
  }
  if (id === 'discord') {
    return translate('bots.connectors.addAnotherServer', 'Add another server')
  }
  return translate('bots.connectors.addAnotherWorkspace', 'Add another workspace')
}

export function useIMessageSupported(hostId: ExecutionHostId) {
  const local = useSyncExternalStore(
    subscribeLocalRuntimeCapabilityObservation,
    readLocalRuntimeCapabilitiesOrUnknown
  )
  const server = useBotHostHas(hostId, IMESSAGE_HOST_CAPABILITY)
  const supported =
    hostId === LOCAL_EXECUTION_HOST_ID ? local?.includes(IMESSAGE_HOST_CAPABILITY) : server
  return Boolean(supported)
}

export const readIMessageSupported = (hostId: ExecutionHostId) =>
  hostId === LOCAL_EXECUTION_HOST_ID
    ? readLocalRuntimeCapabilitiesOrUnknown()?.includes(IMESSAGE_HOST_CAPABILITY)
    : botHostHas(hostId, IMESSAGE_HOST_CAPABILITY)
