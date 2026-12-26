import React from 'react'
import { Landmark } from 'lucide-react'
import { getBrandIcon } from './brand-icons'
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

const binanceLine = (t: Translate) =>
  t('investment.apps.binance', 'Crypto markets · Regional restrictions apply')
const marketsLine = (t: Translate) =>
  t('investment.apps.markets', 'Market data and company financials')
const cryptoLine = (t: Translate) =>
  t('investment.apps.crypto', 'Public quotes · Add both keys for account access')
const stocksLine = (t: Translate) =>
  t('investment.apps.stocks', 'Korean stocks · Quotes, balances and orders')
const appLines = new Map<string, (t: Translate) => string>([
  ['coingecko', (t) => t('investment.apps.coingecko', 'Crypto prices · Free or Pro')],
  ['binance-public', binanceLine],
  ['binance', binanceLine],
  ['defillama-public', (t) => t('investment.apps.defillama', 'DeFi protocols and liquidity')],
  ['defillama', (t) => t('investment.apps.defillamaPlan', 'DeFi data · API plan required')],
  ['eodhd', (t) => t('investment.apps.eodhd', 'Market history · Sign in or use an API key')],
  ['alphavantage', marketsLine],
  ['fmp', marketsLine],
  ['quartr', (t) => t('investment.apps.quartr', 'Earnings calls and presentations')],
  ['ibkr', (t) => t('investment.apps.ibkr', 'Use an AI Partition with Review & Approve')],
  ['sec', (t) => t('investment.apps.sec', 'US filings, XBRL facts and 13F holdings')],
  ['fred', (t) => t('investment.apps.fred', 'US economic data')],
  ['alpaca', (t) => t('investment.apps.alpaca', 'Local app · Paper trading')],
  ['ccxt', (t) => t('investment.apps.ccxt', 'Local app · Crypto exchanges')],
  ['dart', (t) => t('investment.apps.dart', 'Korean company filings')],
  ['ecos', (t) => t('investment.apps.ecos', 'Korean economic data')],
  ['krx', (t) => t('investment.apps.krx', 'Korean stock market data')],
  [
    'toss',
    (t) => t('investment.apps.toss', 'Korean stocks · Quotes, holdings, valuation and orders')
  ],
  ['upbit', cryptoLine],
  ['bithumb', cryptoLine],
  ['kis', stocksLine],
  ['kiwoom', stocksLine]
])

export function appLine(app: InvestmentApp, t: Translate): string {
  return appLines.get(app.id)?.(t) ?? app.name
}

export function AppMark({
  app,
  size
}: {
  app: InvestmentApp
  size: 'sm' | 'md' | 'lg' | 'catalog'
}): React.JSX.Element {
  const src = getBrandIcon(app.id)
  return (
    <BotAppLogo
      size={size}
      icon={
        src ? (
          <img
            src={src}
            alt=""
            draggable={false}
            className="size-4/5 rounded-sm bg-brand-mark object-contain"
          />
        ) : (
          <Landmark aria-hidden className="size-4" />
        )
      }
    />
  )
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
  const environment = app.trading === 'paper' ? 'paper' : meta?.environment
  const badge =
    app.trading &&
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

export function setupError(error: unknown, t: Translate): string {
  const message = error instanceof Error ? error.message : ''
  return investmentErrorMessage(message, t)
}

export function investmentReadError(issue: string, t: Translate) {
  switch (issue) {
    case 'quota':
      return t('investment.apps.readQuota', 'Check the provider’s request limit before retrying.')
    case 'SERVICE':
      return t(
        'investment.apps.readService',
        'The provider couldn’t complete the request. Try again later.'
      )
    case 'profile':
      return t(
        'investment.apps.linkMissing',
        'The saved connection or bot link is missing. Reconnect this bot.'
      )
    case 'workspace':
      return t(
        'investment.apps.workspaceAccess',
        'Enable this connection for this workspace and agent in Settings.'
      )
    default:
      return investmentErrorMessage(`INVESTMENT_${issue}`, t)
  }
}

function investmentErrorMessage(message: string, t: Translate) {
  if (message.includes('INVESTMENT_STALE')) {
    return t('investment.apps.refresh', 'Reload to check which changes were saved.')
  }
  if (message.includes('INVESTMENT_ACCOUNT')) {
    return t(
      'investment.apps.accountRequired',
      'Enter a valid account number for balances and orders.'
    )
  }
  if (message.includes('INVESTMENT_AUDIENCE')) {
    return t('investment.apps.private', 'Requires an active private bot without mirrors.')
  }
  if (message.includes('EGW00133')) {
    return t(
      'investment.apps.cooldown',
      'KIS issues one token per minute. Wait a minute and try again.'
    )
  }
  if (message.includes('INVESTMENT_QUOTA')) {
    return t(
      'investment.apps.quota',
      'The provider’s request limit blocked verification. Check your quota and reset time before trying again.'
    )
  }
  if (message.includes('INVESTMENT_AUTH')) {
    return t(
      'investment.apps.authError',
      'The provider rejected the credentials. Check the key and its activation status.'
    )
  }
  if (message.includes('INVESTMENT_ACCESS')) {
    return t(
      'investment.apps.accessError',
      'Access denied. Check API permissions and allowed IP addresses.'
    )
  }
  if (message.includes('INVESTMENT_NETWORK')) {
    return t(
      'investment.apps.networkError',
      'Couldn’t reach the provider securely. Check your network and proxy settings.'
    )
  }
  if (message.includes('INVESTMENT_SERVICE')) {
    return t(
      'investment.apps.serviceError',
      'The provider couldn’t complete verification. Try again later.'
    )
  }
  if (message.includes('INVESTMENT_KEYRING')) {
    return t(
      'investment.apps.keyringError',
      'Couldn’t save credentials securely. Unlock the system keyring and try again.'
    )
  }
  if (message.includes('INVESTMENT_VERIFY')) {
    return t(
      'investment.apps.verifyError',
      'Verification failed. Check your details and try again.'
    )
  }
  return t('investment.apps.connectError', 'Couldn’t connect. Check the setup guide and try again.')
}
