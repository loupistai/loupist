import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import { wikiCommands } from './lens'

const portfolioHelp: Record<string, string> = {
  list: 'List portfolios and revisions in this profile, including deleted books available for undo.',
  create:
    'Create a profile portfolio with --book <id> and --mode live or paper. Use --cash <amount> with --currency <code> for an initial balance. Each position has its own currency.',
  rename: 'Change the display name. The book ID and history are preserved.',
  delete: 'Remove a portfolio from the active list. Undo restores its positions.',
  undo: 'Revert the latest recorded revision. Live marks do not create undo steps.',
  history: 'List recorded changes for --book <id>, newest first. Live marks do not add revisions.',
  summary:
    'Show position counts, reported valuations and P&L by unit and currency. Cash needs a valuation to count toward totals.',
  propose: 'Save a workspace draft for later application.',
  apply: 'Commit a pending draft at its expected revision.',
  discard: 'Discard a pending draft.',
  ingest:
    'Commit one JSON snapshot or delta immediately. A complete snapshot replaces all positions.',
  stream:
    'Commit NDJSON frames from stdin until EOF or a sequence gap. Read each receipt before continuing.'
}

const ingestNotes = [
  'Send original UTF-8 CSV or JSON (up to 1 MiB). Use entity for a company name, including private companies. Use symbol or ticker for a code. Preserve leading zeros and include both name and code when the source links them.',
  'Listing qualifiers are venue (MIC such as XKOS or a supported Wikidata ID), quoteCurrency and terms. Symbols like 036930.KQ and VOD.L also carry a venue.',
  'Standard IDs are lei (issuer), isin and figi. Optional figiLevel accepts trading_venue (default), composite, share_class, crypto_asset, crypto_pair or crypto_product.',
  'No company ID is needed for SOL, BTC, ETFs, FX or other instruments. Set instrument to the source category. Only instrument=crypto accepts network and contract. A contract requires network. Omit lei on instruments.',
  'Include period or date, metric, value, unit, scope and basis. Include currency for money or per-share figures. Optional fields are lang and scale. Wide rows use metric headers in place of metric and value.',
  'Use metric and value for tvl, net_flow, market_cap and funding_rate. Other custom measures require an explicit instrument.',
  'An incomplete receipt saves no rows. Check issues for the first failing row and reason. Never guess missing identifiers.'
]

function summary(path: string, verb: string) {
  if (path.startsWith('portfolio ')) {
    return portfolioHelp[verb]
  }
  if (path === 'knowledge recall') {
    return 'Find World relationships and Lens pages with source excerpts. Use --library world or lens to search only one.'
  }
  if (path === 'knowledge record') {
    return 'Save one source to World (structured figures and/or relationships), Lens (synthesis or claims), or both. Each destination has a separate receipt. Reuse --request-id only for an identical retry.'
  }
  if (path === 'knowledge ingest') {
    return 'Save eligible CSV or JSON structured observations to World (with optional --title, --url, --publisher provenance). Price series create a separate chart.'
  }
  if (verb === 'propose') {
    return 'Save a sourced relationship between two named subjects (companies, products, facilities, regulators, funds, protocols, etc.). Include an optional public http(s) url in the JSON. Use knowledge record figures or knowledge ingest for standalone metrics.'
  }
  if (verb === 'models') {
    return 'List available extraction agents, model options and supported reasoning efforts.'
  }
  if (verb === 'configure') {
    return 'Choose --agent <agent> --model <option> for background extraction, --agent chat for direct writes, or --agent unset to restore the default.'
  }
  if (verb === 'graph') {
    return 'Read the World graph. Use --from with a visible entity ID to inspect its neighborhood.'
  }
  if (verb === 'extract') {
    return 'Queue a public article for background World extraction in an enabled owner chat. A queued receipt confirms submission only.'
  }
  if (verb === 'withdraw') {
    return 'Retract a saved revision and retain its history.'
  }
  return `${path} in the selected workspace.`
}

function requiredFlag(path: string, key: string): boolean {
  if (path.endsWith(' program register')) {
    return key === 'name' || key === 'command'
  }
  if (path.includes(' program ')) {
    return key === 'expected-revision'
  }
  if (path.startsWith('portfolio ')) {
    return (
      (key === 'book' && path !== 'portfolio list' && path !== 'portfolio summary') ||
      key === 'mode' ||
      (key === 'name' && path === 'portfolio rename') ||
      path === 'portfolio apply'
    )
  }
  return (
    (path.endsWith(' configure') && key === 'agent') ||
    (/ (paths|compare)$/.test(path) && (key === 'from' || key === 'to'))
  )
}

function command(
  path: string,
  values: string[] = [],
  position?: string,
  input = false
): CommandSpec {
  const acceptsRequestId = !path.includes(' program ') && path !== 'knowledge recall'
  const canMark = path === 'portfolio ingest' || path === 'portfolio stream'
  const flags = [
    'workspace',
    ...(acceptsRequestId ? ['request-id'] : []),
    ...values,
    ...(position ? [position] : [])
  ]
  const booleanFlags = [
    ...(input ? ['stdin'] : []),
    ...(canMark ? ['marks-only'] : []),
    ...(path === 'knowledge recall' ? ['brief'] : []),
    ...(path === 'portfolio list' ? ['pending'] : [])
  ]
  const verb = path.split(' ').at(-1)!
  return {
    path: path.split(' '),
    summary: summary(path, verb),
    usage: [
      'loupist',
      path,
      position && `<${position}>`,
      input && '--stdin',
      canMark && '[--marks-only]',
      path === 'knowledge recall' && '[--brief]',
      ...values.map((name) =>
        requiredFlag(path, name) ? `--${name} <value>` : `[--${name} <value>]`
      ),
      path === 'portfolio list' && '[--pending]',
      '[--workspace <id>]',
      acceptsRequestId && '[--request-id <id>]',
      '[--json]'
    ]
      .filter(Boolean)
      .join(' '),
    notes: path.startsWith('portfolio ')
      ? [
          ...(input
            ? [
                'Use portfolio.v1 JSON with the current book revision as baseRevision and Unix microseconds for observedUs. A complete snapshot removes omitted positions.',
                'Changes only to valuation, unrealizedPnl, quote or observation times refresh live values without a new revision. After each committed receipt, advance seq and use result.revision as baseRevision even when unchanged.',
                ...(canMark
                  ? [
                      'Use --marks-only to reject changes to holdings. Send complete rows including any costBasis.'
                    ]
                  : []),
                'Totals include only reported valuations. For cash in its own currency, supply the balance as both quantity and valuation amount.'
              ]
            : []),
          ...(canMark
            ? [
                'Read each receipt. On resnapshot_required, reread the book and restart from a complete source snapshot. Use separate live books per account.'
              ]
            : []),
          'See loupist skills get loupist-portfolio for the frame format and a local sync example.'
        ]
      : [
          ...(values.includes('audience')
            ? [
                'Local owner scripts can use --audience project with --as-of <ISO time> for project backtests. Results include verified citations and origin labels.'
              ]
            : []),
          ...(path === 'knowledge ingest' ? ingestNotes : []),
          ...(verb === 'extract'
            ? [
                'Pipe plain UTF-8 text up to 16 KiB. Provide a public source URL, title, publisher and YYYY-MM-DD publication date when known. Use the speaking organization as publisher for official first-person releases.',
                'Outside a chat, a selected passage up to 1 KiB requires desktop approval. Configuration changes always require owner approval.'
              ]
            : []),
          'See loupist skills get loupist-research for World, Lens and structured imports.'
        ],
    positionalArgs: position ? [position] : [],
    valueFlags: flags,
    booleanFlags,
    allowedFlags: [...CLI_GLOBAL_FLAGS, ...flags, ...booleanFlags],
    destructive: [
      'apply',
      'discard',
      'withdraw',
      'cancel',
      'configure',
      'delete',
      'undo',
      'ingest',
      'extract',
      'stream',
      'rename',
      'propose',
      'record'
    ].includes(verb)
  }
}
const worldPageFlags = ['audience', 'cursor', 'limit', 'generation', 'as-of', 'valid-at']
const worldGraphFlags = ['from', 'to', 'hops', 'community', ...worldPageFlags]

function worldCommands(verbs: string[]) {
  const flags: Record<string, string[]> = {
    graph: ['mode', 'query', ...worldGraphFlags],
    search: worldPageFlags,
    paths: worldGraphFlags,
    compare: worldGraphFlags,
    configure: ['agent', 'model', 'effort'],
    extract: ['title', 'url', 'publisher', 'date'],
    propose: ['expected-revision'],
    withdraw: ['expected-revision'],
    apply: ['expected-revision']
  }
  return verbs.flatMap((verb) =>
    ['knowledge world', 'world'].map((prefix) =>
      command(
        `${prefix} ${verb}`,
        flags[verb] ?? [],
        verb === 'search'
          ? 'query'
          : ['show', 'apply', 'withdraw', 'discard', 'cancel'].includes(verb)
            ? 'ref'
            : undefined,
        ['propose', 'extract'].includes(verb)
      )
    )
  )
}
function programCommands(group: string) {
  const values = [
    'name',
    'command',
    'args',
    'read-only-data',
    'kind',
    'mode',
    'cwd',
    'schedule',
    'targets',
    'connection'
  ]
  return ['list', 'show', 'register', 'edit', 'logs', 'remove'].map((action) => {
    const write = action === 'register' || action === 'edit'
    const spec = command(
      `${group} program ${action}`,
      [
        ...(write ? values : []),
        ...(['edit', 'remove'].includes(action) ? ['expected-revision'] : [])
      ],
      ['list', 'register'].includes(action) ? undefined : 'id'
    )
    return {
      ...spec,
      destructive: action === 'remove' || action === 'edit',
      summary:
        action === 'edit' || action === 'remove'
          ? 'Requires --expected-revision from show. Removal, execution changes and switching into or out of Live or Paper stop the local process. Name, shortcut and other label edits keep it running.'
          : write
            ? 'Save stopped code. Review and start it in Automations → My code. Indirect commands require separate approval.'
            : spec.summary,
      notes: write
        ? [
            'Use --read-only-data as a JSON array of mutable CSV files passed after the script. Their paths stay bound to approval.',
            'Use --name and --command with --args as a JSON array. --kind daemon (default) or scheduled with --schedule "*/5 * * * *" or 5m. --cwd defaults to the workspace. --mode paper, live, data or research is a label only.',
            'Link objects with --targets \'[{"kind":"chart","id":"daily"},{"kind":"portfolio","id":"paper"}]\'. On edit, [] clears shortcuts. Links alone do not write data.',
            'Optional --connection \'{"location":"server","management":"independent","name":"Feed"}\' describes a local adapter for an existing program. Read loupist-automation for the adapter contract.',
            'Only the user may enable automatic or background starts for a workspace executable or a direct Node, Python, Bun, Deno, tsx or uv script. Changed code and environment files require approval again. Store checkpoints outside approved files.',
            'Read LOUPIST_CLI_COMMAND and LOUPIST_WORKSPACE_ID. Only selected system variables and absolute PATH entries pass through. Shell secrets from .zshrc are unavailable.',
            'Implement exponential backoff with jitter and gap backfill. Resume the same stream at feed.seq + 1 after reading the chart. Loupist may retry an approved background daemon up to five times after failure. Flush logs, handle SIGTERM and save checkpoints regularly.',
            'See loupist skills get loupist-automation for authoring details.'
          ]
        : ['See loupist skills get loupist-automation for My code and scheduled agent runs.']
    }
  })
}
export const workspaceCommands = [
  ...programCommands('automations'),
  ...programCommands('automation'),
  command('portfolio list', ['book']),
  command('portfolio create', ['book', 'name', 'mode', 'cash', 'currency']),
  command('portfolio rename', ['book', 'name', 'expected-revision']),
  command('portfolio delete', ['book', 'expected-revision']),
  command('portfolio history', ['book', 'limit', 'before-revision']),
  command('portfolio summary', ['book']),
  ...['propose', 'ingest', 'stream'].map((action) =>
    command(`portfolio ${action}`, [], undefined, true)
  ),
  command('portfolio apply', ['expected-revision'], 'proposal-id'),
  command('portfolio discard', [], 'proposal-id'),
  command('portfolio undo', ['book', 'expected-revision']),
  command('knowledge recall', ['library'], 'query'),
  command('knowledge record', [], undefined, true),
  command('knowledge ingest', ['title', 'url', 'publisher'], undefined, true),
  ...worldCommands([
    'list',
    'show',
    'history',
    'propose',
    'apply',
    'discard',
    'withdraw',
    'graph',
    'search',
    'paths',
    'compare',
    'models',
    'configure',
    'extract',
    'status',
    'cancel'
  ]),
  ...wikiCommands
]
