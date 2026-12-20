import React from 'react'
import { Badge } from '@/components/ui/badge'
import { BotAppLogo } from '@/components/bots/apps/BotAppRow'
import type { Translate } from '@/i18n/use-translate'
import type { BotOwnTool } from '../../../../../shared/bot-tools'
import { INVESTMENT_APPS, type InvestmentApp } from '../../../../../shared/loupist/investment-apps'

export function investmentAppOf(tool: BotOwnTool): InvestmentApp | undefined {
  return tool.managed?.provider === 'investment'
    ? INVESTMENT_APPS.find((app) => app.id === tool.managed?.id)
    : undefined
}

export function appLine(app: InvestmentApp, t: Translate): string {
  switch (app.id) {
    case 'coingecko':
      return t('investment.apps.coingecko', 'Crypto prices · Free or Pro')
    case 'binance-public':
    case 'binance':
      return t('investment.apps.binance', 'Crypto markets · Regional restrictions apply')
    case 'defillama-public':
    case 'defillama':
      return t('investment.apps.defillama', 'DeFi protocols and liquidity')
    case 'eodhd':
      return t('investment.apps.eodhd', 'Market history · Sign in or use an API key')
    case 'alphavantage':
    case 'fmp':
      return t('investment.apps.markets', 'Market data and company financials')
    case 'quartr':
      return t('investment.apps.quartr', 'Earnings calls and presentations')
    case 'ibkr':
      return t('investment.apps.ibkr', 'Use an AI Partition with Review & Approve')
    case 'sec':
      return t('investment.apps.sec', 'US filings, XBRL facts and 13F holdings')
    case 'fred':
      return t('investment.apps.fred', 'US economic data')
    case 'alpaca':
      return t('investment.apps.alpaca', 'Local app · Paper trading')
    case 'ccxt':
      return t('investment.apps.ccxt', 'Local app · Crypto exchanges')
    case 'dart':
      return t('investment.apps.dart', 'Korean company filings')
    case 'ecos':
      return t('investment.apps.ecos', 'Korean economic data')
    case 'krx':
      return t('investment.apps.krx', 'Korean stock market data')
    case 'upbit':
    case 'bithumb':
      return t('investment.apps.crypto', 'Public quotes · Add both keys for account access')
    default:
      return t('investment.apps.stocks', 'Korean stocks · Quotes, balances and orders')
  }
}

const MARKS: Readonly<Record<string, string>> = {
  coingecko: 'CG',
  'binance-public': 'BN',
  'defillama-public': 'DL',
  binance: 'BN',
  defillama: 'DL',
  eodhd: 'EO',
  alphavantage: 'AV',
  fmp: 'FM',
  quartr: 'Q',
  ibkr: 'IB',
  sec: 'SE',
  fred: 'FR',
  alpaca: 'A',
  ccxt: 'CX',
  dart: 'D',
  ecos: 'EC',
  krx: 'KR',
  toss: 'T',
  kis: 'KI',
  kiwoom: 'KW',
  upbit: 'U',
  bithumb: 'B'
}

export function AppMark({
  app,
  size
}: {
  app: InvestmentApp
  size: 'sm' | 'md' | 'lg' | 'catalog'
}): React.JSX.Element {
  return (
    <BotAppLogo
      size={size}
      plain
      icon={
        <span
          aria-hidden
          className={size === 'sm' ? 'text-3xs font-semibold' : 'text-sm font-semibold'}
        >
          {MARKS[app.id] ?? app.name.slice(0, 2)}
        </span>
      }
    />
  )
}

export function hasTradingEnvironment(app: InvestmentApp): boolean {
  return Boolean(app.orders) || ['alpaca', 'ibkr', 'binance', 'ccxt'].includes(app.id)
}

export function accessBadge(
  environment: 'live' | 'paper',
  orders: boolean,
  t: Translate
): React.JSX.Element {
  if (environment === 'live' && orders) {
    return (
      <Badge variant="destructive" className="max-w-full whitespace-normal">
        {t('investment.apps.liveOrders', 'Live trading · Orders allowed')}
      </Badge>
    )
  }
  return (
    <Badge
      variant={environment === 'paper' ? 'outline' : 'secondary'}
      className="max-w-full whitespace-normal"
    >
      {orders
        ? t('investment.apps.paperOrders', 'Paper trading · Orders allowed')
        : environment === 'paper'
          ? t('investment.apps.paperRead', 'Paper trading · Read only')
          : t('investment.apps.liveRead', 'Live trading · Read only')}
    </Badge>
  )
}

export function describeOwnTool(tool: BotOwnTool, t: Translate) {
  const app = investmentAppOf(tool)
  if (!app) {
    return undefined
  }
  const meta = tool.managed?.meta
  const environment = app.id === 'alpaca' ? 'paper' : meta?.environment
  const badge =
    hasTradingEnvironment(app) &&
    (environment === 'live' || environment === 'paper') &&
    typeof meta?.orders === 'boolean'
      ? accessBadge(environment, meta.orders, t)
      : undefined
  return {
    name: app.name,
    line: appLine(app, t),
    badge,
    logo: (size: 'sm' | 'catalog') => <AppMark app={app} size={size} />
  }
}
