import type { BotTemplate } from './bot-templates'
import {
  investmentApps,
  type InvestmentApp,
  type InvestmentMarket,
  type InvestmentSlot
} from '../loupist/investment-apps'
import {
  connectedInvestmentProfile,
  investmentProfile,
  investmentSlotChoices
} from '../loupist/investment-profiles'
import type { McpServer } from '../mcp-servers/mcp-servers'

export type MarketScope = 'all' | 'global-us' | 'korea' | 'crypto'
type Profile = Pick<McpServer, 'managed' | 'keyMissing' | 'signIn' | 'id'>
export type MarketHint = { market?: string | null; currency?: string | null; name?: string | null }
const markets: Record<MarketScope, InvestmentMarket[]> = {
  all: ['us', 'kr', 'crypto'],
  'global-us': ['us'],
  korea: ['kr'],
  crypto: ['crypto']
}

function assetScope({ market, currency, name }: MarketHint): MarketScope | undefined {
  if (
    /crypto|binance|upbit|bithumb|coinbase|kraken/i.test(market ?? '') ||
    /^(USDT|USDC|BTC|ETH)$/i.test(currency ?? '') ||
    /^(?:[A-Z0-9]{2,12}[/-](?:USDT?|USDC|BTC|ETH|KRW)|KRW-[A-Z0-9]+)$/i.test(name ?? '')
  ) {
    return 'crypto'
  }
  if (/^(KRX|XKRX|XKOS|KOSPI|KOSDAQ|KR)$/i.test(market ?? '') || currency === 'KRW') {
    return 'korea'
  }
  if (
    /^(NASDAQ|NYSE|XNYS|XNAS|US|JP|LSE|TSE)$/i.test(market ?? '') ||
    /^(USD|JPY|EUR|GBP|CAD|HKD)$/i.test(currency ?? '')
  ) {
    return 'global-us'
  }
  return undefined
}

export function inferTemplateMarketScope(
  servers: readonly Profile[],
  assets: readonly MarketHint[],
  locale: string
): MarketScope {
  const scopes = new Set<MarketScope>()
  for (const app of investmentApps(locale, true)) {
    if (!investmentProfile(servers, app.id) || app.kind === 'local') {
      continue
    }
    scopes.add(
      app.markets.includes('crypto') ? 'crypto' : app.markets.includes('kr') ? 'korea' : 'global-us'
    )
  }
  if (!scopes.size) {
    for (const asset of assets) {
      const scope = assetScope(asset)
      if (scope) {
        scopes.add(scope)
      }
    }
  }
  if (scopes.size > 1) {
    return 'all'
  }
  return [...scopes][0] ?? (/^ko(?:[-_]|$)/i.test(locale) ? 'korea' : 'global-us')
}

function slotsOf(template: BotTemplate): InvestmentSlot[] {
  const slots = [...(template.connectorSlots ?? [])]
  if (slots.includes('filings')) {
    slots.push('earnings')
  }
  return slots
}

export function templateApps(template: BotTemplate): InvestmentApp[] {
  const slots = slotsOf(template)
  return investmentApps('', true).filter((app) => {
    if (app.kind === 'local') {
      return false
    }
    if (app.auth === 'broker' || app.neverAutoAttach) {
      return (
        slots.includes('broker') &&
        (template.id !== 'crypto-analyst' || app.markets.includes('crypto'))
      )
    }
    if (app.markets.includes('crypto')) {
      return slots.includes('crypto')
    }
    return app.slots.some((slot) => slots.includes(slot))
  })
}

export function resolveTemplateConnectors(
  template: BotTemplate | null,
  servers: readonly Profile[],
  scope: MarketScope
) {
  if (!template?.connectorSlots) {
    return []
  }
  const apps = templateApps(template)
  const choices = new Map<string, ReturnType<typeof investmentSlotChoices<Profile>>[number]>()
  const cryptoDesk = template.id === 'crypto-analyst'
  const selectedMarkets = new Set(markets[scope])
  if (cryptoDesk) {
    selectedMarkets.add('crypto')
  }
  for (const slot of slotsOf(template)) {
    for (const market of selectedMarkets) {
      for (const choice of investmentSlotChoices(apps, servers, slot, market)) {
        if (market !== 'us' && !choice.app.markets.includes(market)) {
          continue
        }
        if (!markets[scope].includes(market) && !choice.app.publicFeed) {
          continue
        }
        choices.set(choice.app.id, choice)
      }
    }
  }
  return [...choices.values()].map(({ app, profile, preselected }) => {
    const account = app.auth === 'broker' || app.neverAutoAttach
    const keyless =
      app.publicFeed &&
      app.auth === 'keyless' &&
      app.fields.every((f) => f.optional) &&
      app.markets.every((m) => m === 'crypto' || m === 'global') &&
      !account
    const publicFeed = !!keyless && profile?.managed?.meta?.auth !== 'oauth'
    const tier = account ? 2 : publicFeed && cryptoDesk ? 0 : 1
    return {
      app,
      profile,
      tier,
      readOnly: true,
      available: !!profile || !!keyless,
      checked: preselected && (tier === 0 || (tier === 1 && !!profile && !publicFeed))
    }
  })
}

export function templateAttachments(
  template: BotTemplate | null,
  servers: readonly Profile[],
  ids: readonly string[] | undefined
) {
  return resolveTemplateConnectors(template, servers, 'all').flatMap(
    ({ app, available, profile, tier }) => {
      if (!available || !(ids?.includes(app.id) ?? tier === 0)) {
        return []
      }
      const saved = connectedInvestmentProfile(servers, app)
      if (!saved && (profile || !app.publicFeed)) {
        return []
      }
      return [
        {
          id: app.id,
          options: {
            environment: saved?.managed?.meta?.environment === 'paper' ? 'paper' : 'live',
            orders: false,
            ...(saved ? { profileId: saved.id } : { publicFeed: true })
          }
        }
      ]
    }
  )
}
