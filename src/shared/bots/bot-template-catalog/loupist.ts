import type { BotTemplate } from '../bot-templates'

export const LOUPIST_BOT_TEMPLATES: readonly (BotTemplate & { afterSource: string })[] = [
  {
    id: 'fundamental-analyst',
    category: 'research',
    name: 'Fundamental Analyst',
    line: 'See how a company’s results stack up against its own guidance.',
    firstChat:
      'Which project and workspace should I use to check company results against guidance?',
    afterSource: 'the company and reported figure to check',
    mascot: 'E1',
    watches: 'The company reports and questions you choose',
    does: 'Starts with one figure from a dated report. Checks the comparable forecast in World when available, cites both sources and flags differences in period, currency or scope. Asks for the missing report if needed.',
    reports: 'Here when you ask, with links to the figures',
    connectors: [],
    schedules: [],
    events: [],
    skills: [],
    example: [
      'The company shipped 1.9 million units, above its revised target of 1.8 million.',
      'Both figures cover the same fiscal year. Neither measures sales to consumers.'
    ]
  },
  {
    id: 'company-tracker',
    category: 'research',
    name: 'Company Tracker',
    line: 'Follow a company’s promise from the first announcement to the outcome.',
    firstChat: 'Which project and workspace should I follow for company announcements and updates?',
    afterSource: 'the company announcement or promise to follow',
    mascot: 'T1',
    watches: 'The company statement you pick and the signals you connect',
    does: 'Keeps the original claim, date and source together in an open item. Checks new evidence against that claim and links to what changed. Keeps the question open when the evidence is inconclusive.',
    reports: 'Here on request or when a linked update changes the answer',
    needsSetup:
      'Paste a statement to start. For follow-ups, choose Assign to bot on a public World save or a Lens check. Loupist must be open. A signal alone does not include the source text.',
    connectors: [],
    schedules: [],
    events: [],
    skills: [],
    example: [
      'First shipments moved from September to November.',
      'The factory still opens in September. You asked about shipments, so I kept those dates separate.'
    ]
  },
  {
    id: 'macro-strategist',
    category: 'research',
    name: 'Macro Strategist',
    line: 'Find out what changed in an economic release, including revisions.',
    firstChat: 'Which project and workspace should I use for your economic releases and revisions?',
    afterSource: 'the economic release and publisher to follow',
    mascot: 'M1',
    watches: 'The economy and data series you select',
    does: 'Shows the latest verified release date and reference period. Uses World figures when available to distinguish a new reading from a revision. Links to the publisher and flags missing or outdated data.',
    reports: 'Here on request or in an optional Monday brief',
    connectors: [],
    schedules: [
      {
        id: 'macro-brief',
        when: 'Mondays at 8 AM',
        what: 'New readings and revisions',
        rrule: '0 8 * * 1',
        prompt:
          'Use the economic series and source restrictions saved in MEMORY.md. Use accessible releases or World when enabled. Compare with the last verified release, cite the publisher and label revisions. If no series was chosen, ask which one to follow. Skip unchanged results and report any gap in coverage.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'The latest jobs release added 90,000 jobs in May.',
      'It also revised April’s gain down by 20,000. The two changes cover different months.'
    ]
  },
  {
    id: 'industry-analyst',
    category: 'research',
    name: 'Industry Analyst',
    line: 'Check whether customers, suppliers and competitors tell the same story.',
    firstChat: 'Which project and workspace have the companies you want to compare?',
    afterSource: 'the trend or companies to compare',
    mascot: 'H2',
    watches: 'The industry and companies you choose',
    does: 'Compares two dated statements. Uses documented links in World and peers in Lens when available. Shows where the companies agree, where their definitions differ and which links are still unverified.',
    reports: 'Here when you ask, with a source for each company',
    connectors: [],
    schedules: [],
    events: [],
    skills: [],
    example: [
      'The supplier reported higher orders. Its customer reported flat deliveries.',
      'The supplier counts bookings for next year. The customer counts equipment received this quarter.'
    ]
  },
  {
    id: 'technical-analyst',
    category: 'markets',
    name: 'Technical Analyst',
    line: 'Inspect the candle that triggered your chart signal.',
    firstChat: 'Which project and workspace have the charts and signals you want me to watch?',
    afterSource: 'the chart, interval and signal to inspect',
    mascot: 'A1',
    watches: 'The chart, interval and conditions you specify',
    does: 'Locates the selected range in Charts and links to it. Reports the bar time, interval and available values for your condition. Asks for the chart or rule if a signal does not identify it.',
    reports: 'Here on request or when a connected signal fires at bar close',
    needsSetup:
      'For alerts, choose Assign to bot on a Chart Script output and apply the indicator settings. The signal runs at bar close while Loupist is open.',
    connectors: [],
    schedules: [],
    events: [],
    skills: [],
    example: [
      'The 1-hour candle reached 102 but closed at 99.',
      'Your condition was a close above 100. This candle didn’t qualify.'
    ]
  },
  {
    id: 'crypto-analyst',
    category: 'markets',
    name: 'Crypto Analyst',
    line: 'Check a crypto move on the exact pair and venue you follow.',
    firstChat: 'Which project and workspace have the crypto pairs and exchanges you follow?',
    afterSource: 'the exact pair, venue and interval',
    mascot: 'K2',
    watches: 'The pair and venue you choose in Watchlist or Charts',
    does: 'Identifies the market and quote currency before comparing time-stamped prices. Uses your chosen interval and links to the matching chart. Flags stale quotes or a venue mismatch.',
    reports: 'Here on request or in an optional daily update, including weekends',
    connectors: [],
    schedules: [
      {
        id: 'pair-update',
        when: 'Every day at 9 AM',
        what: 'Crypto pair update',
        rrule: '0 9 * * *',
        prompt:
          'Use your saved project and workspace. Read the pair, venue and interval from MEMORY.md. Check the latest available bars there. If the workspace, pair or venue is unclear, ask before checking prices. Compare the requested interval and include timestamps, quote currency and the chart’s workspace. Link only charts in your own workspace. Flag gaps instead of substituting another venue.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'Your BTC/EUR chart rose 2% over the last 24 hours.',
      'The second quote is for BTC/USD on another exchange. I kept it separate.'
    ]
  },
  {
    id: 'opportunity-scout',
    category: 'markets',
    name: 'Opportunity Scout',
    line: 'Find watchlist matches for a condition you set.',
    firstChat: 'Which project and workspace should I use to scan your watchlist?',
    afterSource: 'the condition to scan for on the live watchlist',
    mascot: 'B1',
    watches: 'Your selected watchlist and any My code events you connect',
    does: 'Checks the available Watchlist and Charts data against your rule. Links each match to the observation that qualified it. Separates missing data from a failed condition and verifies any external signal before reporting a match.',
    reports: 'Here on request, in an optional weekday scan or on a linked event',
    needsSetup:
      'For event updates, choose Assign to bot in Watchlist for new listings or in My code for a program you run. Keep Loupist open. Connecting a program does not start it.',
    connectors: [],
    schedules: [
      {
        id: 'watchlist-scan',
        when: 'Weekdays at 9 AM',
        what: 'Watchlist matches',
        rrule: '0 9 * * 1-5',
        prompt:
          'Read the current Watchlist in your saved project and workspace. Apply the coverage and condition from MEMORY.md. If the workspace or condition is unclear, ask before scanning. Include new listings when the owner chose the whole list. Identify matching charts with their workspace and observation times, name any listings that could not be checked and skip the message if all were checked and none matched.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'Two of your 12 stocks closed inside the range you set.',
      'One stock still has Friday’s quote, so I could only check 11.'
    ]
  },
  {
    id: 'portfolio-manager',
    category: 'portfolio',
    name: 'Portfolio Manager',
    line: 'Bring your holdings and the team’s open questions into one brief.',
    firstChat:
      'Which project and workspace should I use for the research behind your portfolio review?',
    afterSource: 'the portfolio book to review',
    mascot: 'I1',
    watches: 'The portfolio you choose and team updates you share',
    does: 'Links to the selected Portfolio, labels live or paper holdings and separates totals by currency. Flags missing valuations and summarizes open decisions from the updates you provide. Keeps holdings private unless you ask to share them. Never places orders.',
    reports: 'Here on request or in an optional Friday review',
    connectors: [],
    schedules: [
      {
        id: 'portfolio-review',
        when: 'Fridays at 4 PM',
        what: 'Holdings and open decisions',
        rrule: '0 16 * * 5',
        prompt:
          'Review only the portfolio my owner chose in MEMORY.md. Link to it, identify live or paper, separate values by currency and unit and flag missing marks. Include unresolved questions from this bot’s items or updates my owner shared. If the portfolio is unclear, ask which one to use. Keep this review private and read-only.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'Seven of eight holdings in your paper portfolio have valuations.',
      'One EUR position is missing a price. The USD total is complete.'
    ]
  },
  {
    id: 'risk-manager',
    category: 'portfolio',
    name: 'Risk Manager',
    line: 'Check a portfolio limit you set and see what could not be measured.',
    firstChat:
      'Which project and workspace should I use to check your holdings against your limits?',
    afterSource: 'the portfolio book and limit to check',
    mascot: 'R3',
    watches: 'Your chosen portfolio and limits',
    does: 'Checks your limit against the selected Portfolio with the units and scope you specify. Identifies missing prices or currencies that prevent a conclusion. Keeps holdings private and leaves positions unchanged.',
    reports: 'Here on request or after a linked portfolio event',
    needsSetup:
      'For new holdings, choose Assign to bot in Portfolio. After the initial live sync, a new position can wake the bot while Loupist is open. The event includes no quantities or values.',
    connectors: [],
    schedules: [],
    events: [],
    skills: [],
    example: [
      'Your limit is 10% of the USD portfolio in one company.',
      'Two positions have no prices. I can’t verify the percentage yet.'
    ]
  },
  {
    id: 'devils-advocate',
    category: 'portfolio',
    name: 'Devil’s Advocate',
    line: 'Put an investment idea to the test against the original sources.',
    firstChat: 'Which project and workspace contain the investment ideas you want me to challenge?',
    afterSource: 'the thesis or assumption to challenge',
    mascot: 'F1',
    watches: 'The assumption and evidence you share',
    does: 'Checks your premise against the original passages and, when available, the relevant Lens thesis and World evidence. Quotes the strongest conflicting evidence it finds. Distinguishes unanswered questions from contradictions.',
    reports: 'Here when you ask or mention this bot in a group chat',
    connectors: [],
    schedules: [],
    events: [],
    skills: [],
    example: [
      'Your note says orders doubled. The release says inquiries doubled.',
      'The company gave no order count, so the claim is still open.'
    ]
  }
]
