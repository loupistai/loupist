import { BINANCE_MCP_URL } from './binance-mcp'

export type InvestmentField = {
  key: string
  optional?: boolean
  visible?: boolean
  hint?: string
  pattern?: RegExp
}
export type InvestmentSlot = 'filings' | 'macro' | 'market' | 'crypto' | 'broker' | 'earnings'
export type InvestmentMarket = 'global' | 'us' | 'kr' | 'crypto'
export type InvestmentAuth = 'keyless' | 'api-key' | 'oauth' | 'broker'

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
  paper?: boolean
  orders?: boolean
  oauth?: boolean
  aliases?: string
  command?: string
}

const key = (key: string, pattern?: RegExp): InvestmentField => ({ key, pattern })
const optional = (key: string): InvestmentField => ({ key, optional: true })
const visibleField = (key: string, pattern: RegExp): InvestmentField => ({
  key,
  pattern,
  visible: true
})
const stockAccount = (key: 'KIS_ACCOUNT' | 'KIWOOM_ACCOUNT'): InvestmentField => ({
  ...visibleField(key, /^\d{10}$/),
  optional: true
})

const globalApp = {
  region: 'global',
  markets: ['global'],
  slots: ['market'],
  auth: 'oauth',
  neverAutoAttach: false,
  fields: []
} as const
const kr = {
  region: 'kr',
  markets: ['kr'],
  auth: 'api-key',
  neverAutoAttach: false,
  kind: 'builtin'
} as const
const accountOnly = { auth: 'broker', slots: ['broker', 'market'], neverAutoAttach: true } as const
const broker = { ...kr, ...accountOnly, orders: true } as const
export const INVESTMENT_APPS: readonly InvestmentApp[] = [
  {
    ...globalApp,
    markets: ['crypto'],
    slots: ['crypto', 'market'],
    auth: 'keyless',
    id: 'coingecko',
    publicFeed: true,
    name: 'CoinGecko',
    kind: 'remote',
    url: 'https://mcp.api.coingecko.com/mcp',
    docs: 'https://docs.coingecko.com/ai-integration/mcp-server',
    fields: [{ ...optional('COINGECKO_PRO'), visible: true, pattern: /^true$/ }],
    alternate: { field: 'COINGECKO_PRO', url: 'https://mcp.pro-api.coingecko.com/mcp', oauth: true }
  },
  {
    ...globalApp,
    ...accountOnly,
    markets: ['crypto'],
    slots: ['broker', 'crypto', 'market'],
    id: 'binance',
    name: 'Binance',
    kind: 'remote',
    url: BINANCE_MCP_URL,
    oauth: true,
    docs: 'https://agent.binance.com/'
  },
  {
    ...globalApp,
    markets: ['crypto'],
    slots: ['crypto'],
    id: 'defillama',
    name: 'DefiLlama',
    kind: 'remote',
    url: 'https://mcp.defillama.com/mcp',
    oauth: true,
    docs: 'https://defillama.com/mcp'
  },
  {
    ...globalApp,
    id: 'defillama-public',
    name: 'DefiLlama Public',
    kind: 'builtin',
    auth: 'keyless',
    publicFeed: true,
    slots: ['crypto'],
    markets: ['crypto'],
    docs: 'https://api-docs.defillama.com/'
  },
  {
    ...globalApp,
    id: 'binance-public',
    name: 'Binance Public',
    kind: 'builtin',
    auth: 'keyless',
    publicFeed: true,
    slots: ['crypto'],
    markets: ['crypto'],
    docs: 'https://developers.binance.com/docs/binance-spot-api-docs/faqs/market_data_only'
  },
  {
    ...globalApp,
    slots: ['market', 'macro', 'earnings'],
    id: 'eodhd',
    name: 'EODHD',
    kind: 'remote',
    url: 'https://mcpv2.eodhd.dev/v2/mcp',
    oauth: true,
    docs: 'https://eodhd.com/financial-apis/mcp-server-for-financial-data-by-eodhd',
    fields: [optional('EODHD_API_KEY')],
    alternate: { field: 'EODHD_API_KEY', url: 'https://mcpv2.eodhd.dev/v1/mcp', oauth: false }
  },
  {
    ...globalApp,
    slots: ['market', 'macro', 'earnings'],
    id: 'alphavantage',
    name: 'Alpha Vantage',
    kind: 'remote',
    url: 'https://mcp.alphavantage.co/mcp',
    oauth: true,
    docs: 'https://mcp.alphavantage.co/'
  },
  {
    ...globalApp,
    auth: 'api-key',
    slots: ['market', 'earnings', 'filings'],
    id: 'fmp',
    name: 'Financial Modeling Prep (FMP)',
    kind: 'remote',
    url: 'https://financialmodelingprep.com/mcp',
    docs: 'https://site.financialmodelingprep.com/developer/docs/mcp-server',
    fields: [key('FMP_API_KEY')]
  },
  {
    ...globalApp,
    slots: ['earnings'],
    id: 'quartr',
    name: 'Quartr',
    kind: 'remote',
    url: 'https://mcp.quartr.com/mcp',
    oauth: true,
    docs: 'https://mcp.quartr.com/docs'
  },
  {
    ...globalApp,
    ...accountOnly,
    id: 'ibkr',
    name: 'Interactive Brokers (IBKR)',
    kind: 'remote',
    url: 'https://api.ibkr.com/v1/api/mcp-public',
    oauth: true,
    docs: 'https://www.interactivebrokers.com/en/trading/ai-integrations.php'
  },
  {
    ...globalApp,
    auth: 'keyless',
    markets: ['us'],
    slots: ['filings'],
    id: 'sec',
    name: 'SEC EDGAR',
    kind: 'builtin',
    docs: 'https://www.sec.gov/about/developer-resources',
    fields: [visibleField('SEC_CONTACT', /^[^\s@]+@[^\s@]+\.[^\s@]+$/)],
    aliases: 'XBRL 13F'
  },
  {
    ...globalApp,
    auth: 'api-key',
    markets: ['us'],
    slots: ['macro'],
    id: 'fred',
    name: 'FRED',
    kind: 'builtin',
    docs: 'https://fred.stlouisfed.org/docs/api/api_key.html',
    fields: [key('FRED_API_KEY', /^[a-z0-9]{32}$/)]
  },
  {
    ...globalApp,
    ...accountOnly,
    markets: ['us', 'crypto'],
    slots: ['broker', 'market', 'crypto'],
    id: 'alpaca',
    name: 'Alpaca',
    kind: 'local',
    command: 'alpaca-mcp-server',
    docs: 'https://github.com/alpacahq/alpaca-mcp-server'
  },
  {
    ...globalApp,
    markets: ['crypto'],
    slots: ['crypto', 'market'],
    auth: 'keyless',
    neverAutoAttach: true,
    id: 'ccxt',
    name: 'CCXT',
    kind: 'local',
    command: 'ccxt-mcp',
    docs: 'https://github.com/ccxt/ccxt/tree/master/mcp'
  },
  {
    ...kr,
    slots: ['filings'],
    id: 'dart',
    name: 'OpenDART',
    docs: 'https://opendart.fss.or.kr/',
    fields: [key('DART_API_KEY', /^[A-Za-z0-9]{40}$/)],
    aliases: '전자공시 금융감독원'
  },
  {
    ...kr,
    slots: ['macro'],
    id: 'ecos',
    name: '한국은행 ECOS',
    docs: 'https://ecos.bok.or.kr/api/',
    fields: [key('ECOS_API_KEY', /^[A-Za-z0-9]+$/)],
    aliases: 'Bank of Korea'
  },
  {
    ...kr,
    slots: ['market'],
    id: 'krx',
    name: 'KRX Open API',
    docs: 'https://openapi.krx.co.kr/',
    fields: [key('KRX_API_KEY')],
    aliases: '한국거래소'
  },
  {
    ...broker,
    id: 'toss',
    name: '토스증권 (Toss Securities)',
    docs: 'https://developers.tossinvest.com/docs',
    fields: [
      key('TOSS_CLIENT_ID'),
      key('TOSS_CLIENT_SECRET'),
      { ...visibleField('TOSS_ACCOUNT', /^[1-9]\d{0,15}$/), optional: true }
    ]
  },
  {
    ...broker,
    id: 'kis',
    name: '한국투자증권 (KIS)',
    docs: 'https://apiportal.koreainvestment.com/',
    aliases: '한투 Korea Investment',
    paper: true,
    fields: [key('KIS_APP_KEY'), key('KIS_APP_SECRET'), stockAccount('KIS_ACCOUNT')]
  },
  {
    ...broker,
    id: 'kiwoom',
    name: '키움증권 (Kiwoom)',
    docs: 'https://openapi.kiwoom.com/',
    paper: true,
    fields: [key('KIWOOM_APP_KEY'), key('KIWOOM_SECRET_KEY'), stockAccount('KIWOOM_ACCOUNT')]
  },
  {
    ...broker,
    markets: ['kr', 'crypto'],
    slots: ['broker', 'market', 'crypto'],
    id: 'upbit',
    name: '업비트 (Upbit)',
    docs: 'https://docs.upbit.com/',
    fields: [optional('UPBIT_ACCESS_KEY'), optional('UPBIT_SECRET_KEY')]
  },
  {
    ...broker,
    markets: ['kr', 'crypto'],
    slots: ['broker', 'market', 'crypto'],
    id: 'bithumb',
    name: '빗썸 (Bithumb)',
    docs: 'https://apidocs.bithumb.com/',
    fields: [optional('BITHUMB_ACCESS_KEY'), optional('BITHUMB_SECRET_KEY')]
  }
]

export function investmentApps(locale: string, korea: boolean): InvestmentApp[] {
  return INVESTMENT_APPS.filter(
    (app) => app.region === 'global' || korea || /^ko(?:[-_]|$)/i.test(locale)
  )
}
