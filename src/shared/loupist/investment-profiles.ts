import type { Bot } from '../bot-types'
import { privateBot } from './private-bot'
import { normalizeMcpAgentId } from '../mcp-servers/mcp-servers'
import type { McpServer } from '../mcp-servers/mcp-servers'
import type { InvestmentApp, InvestmentMarket, InvestmentSlot } from './investment-apps'

export function botHostCandidates(servers: readonly McpServer[], bot: Bot) {
  const { agent } = bot
  const candidates = privateBot(bot)
    ? servers
    : servers.filter((server) => server.managed?.provider !== 'investment')
  const normalized = normalizeMcpAgentId(agent)
  return {
    count: candidates.length,
    allowed: candidates.filter(
      (s) => !s.agentsOff.includes(normalized) && !s.agentsOff.includes(agent)
    )
  }
}

type Profile = Pick<McpServer, 'managed' | 'keyMissing' | 'signIn' | 'id'>

export function investmentProfile<T extends Profile>(
  servers: readonly T[],
  id: string
): T | undefined {
  return servers.find(
    (server) => server.managed?.provider === 'investment' && server.managed.id === id
  )
}

export function connectedInvestmentProfile<T extends Profile>(
  servers: readonly T[],
  app: InvestmentApp
): T | undefined {
  const saved = investmentProfile(servers, app.id)
  if (!saved || saved.keyMissing || typeof saved.managed?.meta?.orders !== 'boolean') {
    return undefined
  }
  const oauth =
    saved.managed?.meta?.auth === 'oauth' || (app.oauth && saved.managed?.meta?.auth !== 'api-key')
  return (oauth || saved.signIn) && saved.signIn?.state !== 'signed-in' ? undefined : saved
}

// Call only for an explicit template slot, after applying the user's regional catalog preference.
export function investmentSlotChoices<T extends Profile>(
  apps: readonly InvestmentApp[],
  servers: readonly T[],
  slot: InvestmentSlot,
  market: InvestmentMarket
) {
  return apps
    .filter(
      (app) =>
        app.slots.includes(slot) && (app.markets.includes(market) || app.markets.includes('global'))
    )
    .map((app) => {
      const profile = connectedInvestmentProfile(servers, app)
      const neutral = app.markets.every((m) => m === 'global' || m === 'crypto')
      const availableWithoutSetup =
        app.auth === 'keyless' &&
        neutral &&
        app.fields.every((f) => f.optional) &&
        !investmentProfile(servers, app.id)
      const preselected =
        !app.neverAutoAttach &&
        app.auth !== 'broker' &&
        app.kind !== 'local' &&
        (!!profile || availableWithoutSetup)
      return { app, profile, preselected }
    })
}
