const BOT_CREATE_HELP: Record<string, string> = {
  offer: '--offer                Show the proposal in this chat for the owner to accept',
  name: '--name <name>          Name of the proposed bot',
  purpose: '--purpose <text>       What the bot will do',
  template: '--template <id>        Start from a built-in bot template',
  agent: '--agent <id>           Agent that runs the bot',
  model: '--model <id>           Model for the selected agent',
  effort: '--effort <level>       Reasoning effort for the selected model',
  on: '--on <server>          Saved Loupist server where the bot will run',
  worktree: '--worktree <selector>  Workspace to hand over on creation, repeat for each workspace',
  watches: '--watches <text>       What the bot should monitor',
  does: '--does <text>          How the bot should work',
  reports: '--reports <text>       Where and when the bot should report'
}

const PROGRAM_FLAG_HELP: Record<string, string> = {
  workspace:
    '--workspace <id|name>  Workspace ID or unique name from loupist worktree ps --json (defaults to this workspace)',
  id: '--id <id>              Program ID from program list',
  name: '--name <name>          Display name in Automations',
  'expected-revision': '--expected-revision <uuid> Current revision from program show',
  command: '--command <executable> Local executable, such as python3 or node',
  targets: '--targets <json>        Array of chart or portfolio targets with kind and id',
  connection:
    '--connection <json>    Adapter location, management, name and optional staleAfterSeconds',
  'read-only-data': '--read-only-data <json> Mutable CSV paths passed after the entry script',
  args: '--args <json>          JSON array of literal string arguments',
  kind: '--kind <kind>          daemon or scheduled',
  mode: '--mode <label>         paper, live, data or research (label only)',
  cwd: '--cwd <directory>      Working directory inside the workspace (default .)',
  schedule: '--schedule <schedule>  Local cron expression or interval such as 10s, 5m or 1h'
}

const PORTFOLIO_FLAG_HELP: Record<string, string> = {
  workspace: PROGRAM_FLAG_HELP.workspace,
  book: '--book <id>            Stable portfolio ID in this local profile',
  name: '--name <name>          Portfolio display name',
  cash: '--cash <amount>        Deposit this initial decimal balance with --currency',
  currency: '--currency <code>      Currency of the initial --cash balance, such as USD',
  mode: '--mode <live|paper>    Portfolio mode',
  'request-id': '--request-id <id>      Unique request ID for retry or receipt lookup',
  'expected-revision': '--expected-revision <n> Require this current portfolio revision',
  'before-revision': '--before-revision <n>  Return earlier changes, newest first',
  'marks-only': '--marks-only           Reject book creation and changes to holdings or cost basis',
  stdin: '--stdin                Read UTF-8 JSON frames from standard input',
  limit: '--limit <n>            Number of history entries, up to 100',
  'proposal-id': '--proposal-id <uuid>   Pending draft ID, also accepted positionally',
  pending: '--pending              Include workspace drafts'
}

const CHART_HELP: Record<string, string> = {
  workspace: PROGRAM_FLAG_HELP.workspace,
  object:
    '--object <id>           Exact chart ID, including the chartId returned by watchlist list',
  revision: '--revision <uuid>       Selection ID from read-selection, or latest for current data',
  session: '--session <id>          Request a reveal beside this workspace chat',
  tf: '--tf <interval>           1m, 5m, 15m, 1H, 4H, 1D, 1W or 1M',
  symbol: '--symbol <text>        Optional asset symbol shared by independent charts',
  name: '--name <text>          Display name, up to 64 characters',
  mode: '--mode <mode>          live, batch or fixed',
  'expected-cursor': '--expected-cursor <n>  Current cursor from chart list',
  synthetic: '--synthetic            Label these bars as synthetic data',
  source: '--source <label>       Identify the origin of these prices',
  'stream-id': '--stream-id <id>       Stable feed ID for this chart',
  seq: '--seq <n>               First batch number, starting at 1 or the last feed.seq plus 1',
  add: '--add <study>           MA, EMA, BOLL, VOL, MACD, RSI or KDJ',
  remove: '--remove <study>        Remove one study',
  text: '--text <label>         Overlay or event label',
  kind: '--kind <shape>         Draw level, ray, trend or text. Mark buy, sell, earnings or news',
  points:
    '--points <json>        Array of {timestamp,value} anchors in UTC ms, two for zone or trend',
  'event-date': '--event-date <date>    Event date as YYYY-MM-DD',
  'published-at': '--published-at <date>  Publication date, paired with --event-date'
}

const WATCH_HELP: Record<string, string> = {
  workspace: PROGRAM_FLAG_HELP.workspace,
  name: '--name <text>          Exact cached FIGI or manual label, also accepted positionally',
  id: '--id <uuid>            Row ID from watchlist list, also accepted positionally',
  ticker: '--ticker <symbol>      Listing code as written, including leading zeros',
  lookup: '--lookup <kind>        Opt in to OpenFIGI for a public identifier only',
  'update-id': '--update-id <uuid>     Enrich a matching manual row and keep its chart',
  market: '--market <venue>       Exchange name or market identifier code',
  currency: '--currency <code>      Quote currency for a distinct manual listing',
  'expected-revision': '--expected-revision <n> Current list revision from watchlist list'
}

const KNOWLEDGE_HELP: Record<string, string> = {
  workspace: PROGRAM_FLAG_HELP.workspace,
  audience:
    '--audience project     Include project evidence for a local owner backtest with --as-of',
  'as-of': '--as-of <timestamp>    Include records available by this ISO timestamp',
  target: '--target <label>       Match a forecast target exactly',
  brief: '--brief                Preview fewer World hits and Lens sections without Lens quotes',
  library: '--library <name>       Search only world or lens',
  'request-id': '--request-id <id>      Reuse this ID only for an identical retry',
  agent: '--agent <id>           Processing agent returned by world models',
  model: '--model <option>       Model option for that processing agent',
  effort: '--effort <level>       Reasoning effort supported by this processing model',
  from: '--from <entity>        Origin entity ID or unambiguous label',
  to: '--to <entity>          Destination entity ID or unambiguous label',
  hops: '--hops <n>             Maximum traversal depth',
  generation: '--generation <n>       Graph generation paired with the returned cursor',
  community: '--community <id>       Expand the selected group from the graph overview',
  cursor: '--cursor <n>           Resume a page using its matching --generation',
  query: '--query <text>         Search for entities or evidence',
  mode: '--mode <mode>          neighborhood, ppr, paths or compare',
  stdin: '--stdin                Read the evidence or proposal from standard input'
}

export function loupistFlagHelp(command: string, flag: string): string | undefined {
  if (command === 'bot create') {
    return BOT_CREATE_HELP[flag]
  }
  if (/^automations? program /.test(command)) {
    return PROGRAM_FLAG_HELP[flag]
  }
  if (command.startsWith('portfolio ')) {
    return PORTFOLIO_FLAG_HELP[flag]
  }
  if (command.startsWith('chart ')) {
    return CHART_HELP[flag]
  }
  if (command.startsWith('watchlist ') || command === 'asset search') {
    return WATCH_HELP[flag]
  }
  if (command === 'lens forecast history' && flag === 'brief') {
    return '--brief                Show totals by target and the latest review'
  }
  if (/^(knowledge|world|lens) /.test(command)) {
    return KNOWLEDGE_HELP[flag]
  }
  return undefined
}
