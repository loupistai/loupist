export type InvestmentField = {
  key: string
  optional?: boolean
  visible?: boolean
  account?: 'sequence' | 'ten-digits' | 'default-suffix'
  lowercase?: boolean
  input?: 'email' | 'toggle'
  hint?: 'key40' | 'lower32' | 'sign-in'
  pattern?: RegExp
}
export type InvestmentSlot = 'filings' | 'macro' | 'market' | 'crypto' | 'broker' | 'earnings'
export type InvestmentMarket = 'global' | 'us' | 'kr' | 'crypto'
type InvestmentAuth = 'keyless' | 'api-key' | 'oauth' | 'broker'

type Broker = {
  driver: 'kis' | 'kiwoom' | 'toss' | 'upbit' | 'bithumb'
  currency: string
  quoteSymbol: RegExp
  orderSymbol: RegExp
  amount: RegExp
  probeSymbol: string
  quoteDescription: string
  accountDescription: string
  pairedKeys?: boolean
  accountScopeKey?: string
}

export type InvestmentApp = {
  slots: readonly InvestmentSlot[]
  markets: readonly InvestmentMarket[]
  auth: InvestmentAuth
  neverAutoAttach: boolean
  publicFeed?: boolean
  id: string
  name: string
  region: 'global' | 'kr'
  kind: 'remote' | 'builtin' | 'local'
  docs: string
  fields: readonly InvestmentField[]
  url?: string
  alternate?: { field: string; url: string; oauth: boolean }
  apiKey?: { field: string; location: 'query' | 'header'; name: string }
  readPolicy?: 'broker'
  requestsPerSecond?: number
  dailyQuota?: { status: string; utcOffsetMinutes: number }
  authError?: { code: number; message: RegExp }
  oauth?: boolean
  aliases?: string
  command?: string
} & (
  | { orders: true; broker: Broker; trading: 'live' | 'both' }
  | { orders?: false; broker?: never; trading?: 'live' | 'paper' }
)

export const key = (key: string, pattern?: RegExp): InvestmentField => ({ key, pattern })
export const optional = (key: string): InvestmentField => ({ key, optional: true })
export const visibleField = (key: string, pattern: RegExp): InvestmentField => ({
  key,
  pattern,
  visible: true
})
export const stockAccount = (
  key: string,
  account: 'ten-digits' | 'default-suffix'
): InvestmentField => ({
  ...visibleField(key, /^\d{10}$/),
  account,
  optional: true
})

export const stocks = {
  currency: 'KRW',
  quoteSymbol: /^[0-9A-Z]{6}$/,
  orderSymbol: /^\d{6}$/,
  amount: /^[1-9]\d{0,11}$/,
  probeSymbol: '005930',
  quoteDescription: 'KRX quote for a six-character Korean symbol, e.g. 0101N0.',
  accountDescription: 'Balances and holdings. Only the first page is returned.'
}
const krwPair = /^KRW-[A-Z0-9]{1,16}$/
export const exchange = {
  currency: 'KRW',
  quoteSymbol: krwPair,
  orderSymbol: krwPair,
  amount: /^(?:0|[1-9]\d{0,14})(?:\.\d{1,8})?$/,
  probeSymbol: 'KRW-BTC',
  quoteDescription: 'KRW market quote, e.g. KRW-BTC.',
  accountDescription: 'Balances and holdings.',
  pairedKeys: true
}
