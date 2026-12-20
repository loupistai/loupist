import { expect, it } from 'vitest'
import { BotCreate } from '../rpc-contract/bots-params'
import { BOT_TEMPLATE_GALLERY, botTemplate } from './bot-templates'
import { proposalCreateParams, templateProposal } from './bot-proposal'
import {
  inferTemplateMarketScope,
  resolveTemplateConnectors,
  templateAttachments
} from './bot-template-connectors'

const profile = (id: string) => ({
  id: `source-${id}`,
  managed: {
    id,
    provider: 'investment',
    meta: { orders: false, environment: 'live', auth: 'api-key' }
  }
})
const checked = (
  id: string,
  scope: 'global-us' | 'korea' | 'crypto' | 'all',
  profiles: ReturnType<typeof profile>[] = []
) =>
  resolveTemplateConnectors(botTemplate(id), profiles, scope)
    .filter((row) => row.checked)
    .map((row) => row.app.id)

it('keeps blank proposals free of template access even if a caller supplies connector choices', () => {
  const request = BotCreate.parse(
    proposalCreateParams({ name: 'Custom', purpose: 'Read notes' }, 'pi', {
      templatePackages: true,
      connectorIds: ['sec', 'kis']
    })
  )
  expect(request.fromTemplate).toBeUndefined()
  expect(
    templateAttachments(
      botTemplate(request.fromTemplate?.id),
      [profile('sec'), profile('kis')],
      ['sec', 'kis']
    )
  ).toEqual([])
})

it('uses only the three public crypto feeds without setup and respects an empty selection', () => {
  for (const template of BOT_TEMPLATE_GALLERY) {
    expect(checked(template.id, 'all')).toEqual(
      template.id === 'crypto-analyst' ? ['coingecko', 'defillama-public', 'binance-public'] : []
    )
    expect(templateAttachments(template, [], [])).toEqual([])
    expect(
      BotCreate.parse(
        proposalCreateParams(templateProposal(template), 'pi', { templatePackages: true })
      ).fromTemplate?.id
    ).toBe(template.id)
  }
})

it('gives profile markets precedence, isolates Korea from US filings and preselects connected SEC', () => {
  const servers = [profile('sec'), profile('dart')]
  expect(inferTemplateMarketScope([profile('sec')], [{ currency: 'KRW' }], 'ko')).toBe('global-us')
  expect(inferTemplateMarketScope(servers, [], 'en')).toBe('all')
  expect(inferTemplateMarketScope([], [{ market: 'XKOS' }], 'en')).toBe('korea')
  expect(inferTemplateMarketScope([], [{ name: 'BTC/KRW', currency: 'KRW' }], 'ko')).toBe('crypto')
  expect(inferTemplateMarketScope([], [{ currency: 'EUR' }, { currency: 'KRW' }], 'en')).toBe('all')
  expect(inferTemplateMarketScope([], [], 'ko-KR')).toBe('korea')
  expect(checked('fundamental-analyst', 'global-us', servers)).toEqual(['sec'])
  expect(checked('fundamental-analyst', 'korea', servers)).toEqual(['dart'])
  expect(checked('fundamental-analyst', 'crypto', servers)).toEqual([])
  expect(
    checked('morning-brief', 'all', [profile('fred'), profile('ecos'), profile('krx')]).sort()
  ).toEqual(['ecos', 'fred', 'krx'])
})

it('keeps account access opt-in, scoped to broker templates and read-only even for connected accounts', () => {
  const accounts = ['ibkr', 'binance', 'kis', 'kiwoom', 'toss', 'upbit', 'bithumb'].map(profile)
  const servers = accounts.map((p) => ({
    ...p,
    signIn: { state: 'signed-in' as const, limited: false }
  }))
  const portfolio = botTemplate('portfolio-manager')
  const brokers = resolveTemplateConnectors(portfolio, servers, 'all').filter(
    (row) => row.tier === 2
  )
  expect(
    brokers
      .filter((r) => r.available && !r.checked && r.readOnly)
      .map((r) => r.app.id)
      .sort()
  ).toEqual(['binance', 'bithumb', 'ibkr', 'kis', 'kiwoom', 'toss', 'upbit'])
  expect(templateAttachments(portfolio, servers, ['kis', 'kis', 'ccxt', 'unknown'])).toEqual([
    { id: 'kis', options: { environment: 'live', orders: false, profileId: 'source-kis' } }
  ])
  expect(templateAttachments(botTemplate('fundamental-analyst'), servers, ['kis'])).toEqual([])
  expect(templateAttachments(portfolio, [], ['kis'])).toEqual([])
})
