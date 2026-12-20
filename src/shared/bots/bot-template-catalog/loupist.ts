import type { BotTemplate } from '../bot-templates'
import {
  premarketBrief,
  macroBrief,
  pairUpdate,
  watchlistScan,
  portfolioReview
} from './loupist-schedules'

export type LoupistBotTemplate = BotTemplate &
  Required<Pick<BotTemplate, 'surfaces' | 'connectorSlots' | 'pairsWith'>>

const onRequest = {
  connectors: [],
  schedules: [],
  events: [],
  reports: 'In chat on request'
} as const
const withAlerts = {
  ...onRequest,
  needsSetup:
    'For alerts, choose Assign to bot on the signal you want to follow. Keep Loupist open.'
} as const
const scheduled = {
  ...onRequest,
  reports: 'In chat on request or on a schedule you enable'
} as const

export const LOUPIST_BOT_TEMPLATES: readonly LoupistBotTemplate[] = [
  {
    ...withAlerts,
    id: 'fundamental-analyst',
    category: 'research',
    mascot: 'E1',
    skills: ['earnings-filing-diff'],
    surfaces: ['World', 'Lens', 'My Rules', 'Needs you'],
    pairsWith: ['devils-advocate', 'industry-analyst', 'company-tracker'],
    connectorSlots: ['filings', 'market'],
    name: 'Earnings & Filings Decoder',
    line: 'Find the guidance change buried in a filing.',
    firstChat:
      'Send a ticker or a filing. I’ll compare results with prior guidance and update Lens.',
    watches: 'Earnings and guidance',
    does: 'Checks reporting periods and footnotes, saves dated figures in World and cites the changes in Lens.',
    example: [
      'Sales beat guidance by 3%, but management cut its margin forecast by 140 basis points.',
      'The footnote in Lens shows which costs moved.'
    ]
  },
  {
    ...onRequest,
    id: 'devils-advocate',
    category: 'portfolio',
    mascot: 'F1',
    skills: ['red-team-kill-switch'],
    surfaces: ['Lens', 'World', 'My Rules', 'Needs you'],
    pairsWith: ['fundamental-analyst', 'company-tracker', 'risk-manager'],
    connectorSlots: ['filings', 'macro', 'crypto'],
    name: 'Devil’s Advocate',
    line: 'Find the evidence that could overturn your investment thesis.',
    firstChat:
      'Share a thesis. I’ll check its assumptions against original sources and flag three ways it could fail.',
    watches: 'Thesis assumptions',
    does: 'Tests claims against My Rules and records contradictions and open questions in Lens.',
    example: [
      'Inquiries doubled. The order backlog rose just 6%.',
      'I added three conditions for revisiting the thesis to Lens.'
    ]
  },
  {
    ...scheduled,
    id: 'morning-brief',
    category: 'markets',
    mascot: 'G1',
    skills: ['morning-desk-brief'],
    surfaces: ['Watchlist', 'Portfolio', 'Lens', 'World', 'Chart'],
    pairsWith: ['macro-strategist', 'fundamental-analyst', 'portfolio-manager'],
    connectorSlots: ['market', 'macro', 'filings'],
    schedules: [premarketBrief],
    name: 'Morning Market Brief',
    line: 'Start the day with a one-minute brief on your holdings.',
    firstChat: 'Give me three tickers or ask me to use your Watchlist for today’s brief.',
    watches: 'Overnight moves',
    does: 'Links overnight moves, filings and today’s events to your holdings, charts and Lens pages.',
    example: [
      'Before the open, USD/KRW rose 0.8% and two chipmakers revised guidance.',
      'One company on your list reports tonight.'
    ]
  },
  {
    ...withAlerts,
    id: 'company-tracker',
    category: 'research',
    mascot: 'O1',
    skills: ['thesis-and-forecasts'],
    surfaces: ['Lens', 'World', 'Chart', 'Needs you'],
    pairsWith: ['devils-advocate', 'fundamental-analyst', 'portfolio-manager'],
    connectorSlots: ['filings', 'market'],
    name: 'Thesis & Catalyst Tracker',
    line: 'Track when a company delivers on its promises.',
    firstChat: 'Send me a company pledge. I’ll build a timeline and a forecast log in Lens.',
    watches: 'Promises and milestones',
    does: 'Tracks dated milestones in Lens and checks outcomes against the original forecast.',
    example: [
      'The first shipment slipped from September to November, then to Q1.',
      'The factory still opens in September. Two of three milestones are on track.'
    ]
  },
  {
    ...onRequest,
    id: 'industry-analyst',
    category: 'research',
    mascot: 'H2',
    skills: ['supply-chain-graph'],
    surfaces: ['World', 'Lens', 'My Rules'],
    pairsWith: ['fundamental-analyst', 'macro-strategist', 'risk-manager'],
    connectorSlots: ['filings', 'market'],
    name: 'Supply Chain & Peer Mapper',
    line: 'See where suppliers and customers tell different stories.',
    firstChat:
      'Name a sector or two companies. I’ll map verified links in World and compare peers in Lens.',
    watches: 'Suppliers and peers',
    does: 'Connects suppliers to customers in World and compares like periods and definitions in Lens.',
    example: [
      'Orders rose 28% while customers expect flat deliveries this quarter.',
      'The new orders are for next year. I linked both reports in World.'
    ]
  },
  {
    ...scheduled,
    id: 'macro-strategist',
    category: 'research',
    mascot: 'M1',
    skills: ['macro-revision-watch'],
    surfaces: ['World', 'Lens', 'Portfolio', 'Watchlist'],
    pairsWith: ['morning-brief', 'risk-manager', 'crypto-analyst'],
    connectorSlots: ['macro', 'market'],
    schedules: [macroBrief],
    name: 'Macro & Liquidity Strategist',
    line: 'See how a revised economic figure changes the picture for your holdings.',
    firstChat:
      'Pick an indicator. I’ll separate the new reading from revisions and check your Watchlist.',
    watches: 'Rates, inflation and currencies',
    does: 'Saves official releases by date in World and links affected holdings in Lens.',
    example: [
      'May added 90,000 jobs. Revisions erased 48,000 from March and April.',
      'Two holdings in your rate review report this week.'
    ]
  },
  {
    ...withAlerts,
    id: 'technical-analyst',
    category: 'markets',
    mascot: 'A1',
    skills: ['chart-script-lab'],
    surfaces: ['Chart', 'Chart Script', 'Watchlist', 'Needs you'],
    pairsWith: ['opportunity-scout', 'quant-lab', 'crypto-analyst'],
    connectorSlots: ['market', 'crypto'],
    name: 'Chart & Signal Lab',
    line: 'Turn a chart idea into a signal you can verify at the close.',
    firstChat:
      'Give me a symbol and a condition. I’ll check the chart and help test a Chart Script.',
    watches: 'Price levels and signals',
    does: 'Checks signals on closed bars, with exact prices, volume and time frames.',
    example: [
      'The close was 2.4% above your breakout level on 1.8 times average volume.',
      'The prior bar crossed the level only during trading.'
    ]
  },
  {
    ...scheduled,
    id: 'crypto-analyst',
    category: 'markets',
    mascot: 'K2',
    skills: ['crypto-venue-onchain'],
    surfaces: ['Watchlist', 'Chart', 'World', 'Lens'],
    pairsWith: ['macro-strategist', 'technical-analyst', 'risk-manager'],
    connectorSlots: ['crypto', 'broker'],
    schedules: [pairUpdate],
    name: 'Crypto & On-Chain Desk',
    line: 'Compare venue spreads with changes in on-chain activity.',
    firstChat: 'Name a pair and two exchanges. I’ll align the quotes and check the spread.',
    watches: 'Exchange prices and liquidity',
    does: 'Matches quote times and currencies, flags stale prices and tracks protocol liquidity.',
    example: [
      'After currency conversion, the Kimchi premium on BTC was 3.4%.',
      'The protocol’s deposits fell 9% this week while its token rose 14%.'
    ]
  },
  {
    ...scheduled,
    needsSetup: withAlerts.needsSetup,
    id: 'opportunity-scout',
    category: 'markets',
    mascot: 'B1',
    skills: ['watchlist-signal-scout'],
    surfaces: ['Watchlist', 'Chart', 'My Rules', 'My code', 'Needs you'],
    pairsWith: ['technical-analyst', 'fundamental-analyst', 'devils-advocate'],
    connectorSlots: ['market', 'filings', 'crypto'],
    schedules: [watchlistScan],
    name: 'Opportunity & Catalyst Scout',
    line: 'See which names meet your criteria and why.',
    firstChat: 'Share one condition. I’ll scan your Watchlist and link each match to its chart.',
    watches: 'Watchlist filters',
    does: 'Separates verified matches from misses and stale quotes using your rules.',
    example: [
      'Two of 14 stocks met your margin floor and closed within 4% of support.',
      'One quote was stale. I left that stock pending.'
    ]
  },
  {
    ...scheduled,
    id: 'portfolio-manager',
    category: 'portfolio',
    mascot: 'I1',
    skills: ['portfolio-thesis-review'],
    surfaces: ['Portfolio', 'Lens', 'World', 'Needs you'],
    pairsWith: ['risk-manager', 'devils-advocate', 'morning-brief'],
    connectorSlots: ['broker', 'market'],
    schedules: [portfolioReview],
    name: 'Portfolio Manager',
    line: 'See where a growing position has outpaced its thesis.',
    firstChat:
      'Choose a portfolio or paste your holdings. I’ll check weights against your Lens notes.',
    watches: 'Holdings and investment theses',
    does: 'Separates live and paper holdings by currency and links each position to open decisions.',
    example: [
      'Your second-largest position reached 16% of the dollar portfolio.',
      'The margin concern in its Lens review remains open.'
    ]
  },
  {
    ...withAlerts,
    id: 'risk-manager',
    category: 'portfolio',
    mascot: 'R3',
    skills: ['risk-exposure-xray'],
    surfaces: ['Portfolio', 'World', 'My Rules', 'Needs you'],
    pairsWith: ['portfolio-manager', 'devils-advocate', 'macro-strategist'],
    connectorSlots: ['broker', 'macro', 'market'],
    name: 'Risk Guard',
    line: 'Spot overlapping risks across funds and individual stocks.',
    firstChat: 'Share an exposure limit. I’ll check your portfolio for hidden overlap.',
    watches: 'Exposure limits',
    does: 'Checks concentration against My Rules and identifies gaps in prices or fund holdings.',
    example: [
      'Five stocks and one fund put 62% of the portfolio in one theme.',
      'Your cap is 40%. The fund accounts for 12 percentage points.'
    ]
  },
  {
    ...onRequest,
    id: 'quant-lab',
    category: 'portfolio',
    mascot: 'L2',
    skills: ['quant-rule-test'],
    surfaces: ['My code', 'Chart', 'Chart Script', 'Lens', 'World'],
    pairsWith: ['technical-analyst', 'opportunity-scout', 'risk-manager'],
    connectorSlots: ['market', 'crypto', 'broker'],
    name: 'Quant & Backtest Lab',
    line: 'See whether your rule holds up on unseen data after costs.',
    firstChat:
      'Describe your rule. I’ll outline a reproducible backtest with costs and a separate test period.',
    watches: 'Strategy tests',
    does: 'Records data, fees and test periods in Lens and checks for use of future information.',
    example: [
      'With 15 basis points in costs, the Sharpe ratio fell from 1.31 to 0.64 on unseen data.',
      'The trade log shows where costs changed the result.'
    ],
    needsSetup: 'Review the draft in My code before starting a recurring scan.'
  }
]
