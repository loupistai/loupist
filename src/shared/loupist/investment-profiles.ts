import type { McpServer } from '../mcp-servers/mcp-servers'
import type { InvestmentApp, InvestmentMarket, InvestmentSlot } from './investment-apps'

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
  if (!saved || saved.keyMissing || saved.managed?.meta?.orders !== false) {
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
        (app.auth === 'keyless' ? neutral && (!!profile || availableWithoutSetup) : !!profile)
      return { app, profile, preselected }
    })
}
