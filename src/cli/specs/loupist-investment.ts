import { workspaceCommands } from './loupist'
import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'

function spec(path: string, summary: string, flags: string[], destructive = false): CommandSpec {
  const values = ['workspace', 'session', ...flags]
  return {
    path: path.split(' '),
    summary,
    usage: `loupist ${path} --workspace <id> --session <id> --json ${
      path === 'execution run show'
        ? '(--request-id <id> | --run <id>)'
        : flags.map((flag) => `--${flag} <value>`).join(' ')
    }`,
    allowedFlags: [...CLI_GLOBAL_FLAGS, ...values],
    valueFlags: values,
    destructive
  }
}

function investment(
  path: string,
  summary: string,
  positional?: string,
  write = false
): CommandSpec {
  const workspace = path.startsWith('watchlist')
  const values = [
    ...(positional ? [positional] : []),
    ...(workspace ? ['workspace'] : []),
    ...(path === 'bot source set' ? ['remember'] : []),
    ...(path === 'watchlist add' ? ['market', 'currency'] : []),
    ...(write ? ['expected-revision'] : [])
  ]
  return {
    path: path.split(' '),
    summary,
    usage: [
      'loupist',
      path,
      positional && `<${positional}>`,
      workspace && '[--workspace <id>]',
      path === 'bot source set' && '[--remember <criterion>]',
      path === 'watchlist add' && '[--market <venue>] [--currency <unit>]',
      write && '[--expected-revision <number>]',
      '[--json]'
    ]
      .filter(Boolean)
      .join(' '),
    positionalArgs: positional ? [positional] : [],
    allowedFlags: [...CLI_GLOBAL_FLAGS, ...values],
    valueFlags: values,
    notes: workspace
      ? [
          'Read the latest revision before each write. Use the returned row link in chat and chartId with chart --object. For duplicate symbols include --market and --currency.',
          'See loupist skills get loupist-assets.'
        ]
      : [],
    destructive: write || path === 'bot source set' || path === 'bot source clear'
  }
}

export const chartFlags = {
  open: ['revision', 'session'],
  list: [],
  rename: ['name'],
  delete: ['expected-cursor'],
  mode: ['mode'],
  timeframe: ['tf'],
  indicator: ['add', 'remove'],
  draw: ['kind', 'points', 'text'],
  mark: ['kind', 'points', 'text', 'event-date', 'published-at'],
  zone: ['points', 'text'],
  clear: [],
  'read-selection': ['revision'],
  load: ['tf', 'source', 'symbol', 'mode'],
  stream: ['stream-id', 'seq', 'tf', 'targets']
}
const patchFlags = ['params', 'styles', 'label', 'visible', 'timeframes']
export const studyCommands = [
  ['script history', 'List recent replaced and deleted Chart Scripts, newest first.', [], ['slug']],
  [
    'script restore',
    'Restore an archived Chart Script. Supply the current --expected-hash to replace an existing script.',
    ['slug', 'version-hash'],
    ['expected-hash']
  ],
  ['script list', 'List saved Chart Scripts and their versions.', [], []],
  [
    'script get',
    'Read source by slug or by chart and attached study ID.',
    [],
    ['slug', 'object', 'id', 'version-hash']
  ],
  [
    'script put',
    'Save UTF-8 Chart Script source from stdin or a file.',
    ['slug'],
    ['file', 'expected-hash']
  ],
  [
    'script delete',
    'Delete one saved script, preserving attachments and citations.',
    ['slug', 'expected-hash'],
    []
  ],
  ['script check', 'Compile Chart Script source without saving it.', [], ['file', 'params']],
  [
    'script test',
    'Run a JSON test fixture from stdin or test against chart history.',
    [],
    ['object', 'slug', 'file', 'tail', 'params']
  ],
  [
    'script preview',
    'Preview a saved script or stdin source on the displayed chart history.',
    [],
    ['slug', 'file', 'tail', 'params']
  ],
  [
    'script attach',
    'Attach a tested script version as an independent study.',
    ['slug', 'expected-hash', 'expected-layout'],
    ['preview', 'params', 'styles']
  ],
  [
    'script revise',
    'Apply new source to one attached study and update the library.',
    ['slug', 'id', 'expected-hash', 'expected-layout'],
    ['file', 'preview', 'params', 'styles']
  ],
  ['study catalog', 'Show built-in indicators, inputs, plot keys and defaults.', [], []],
  ['study list', 'Read the chart layout revision and each indicator instance.', [], ['revision']],
  [
    'study add',
    'Attach an independent indicator and return its ID.',
    ['type', 'expected-layout'],
    patchFlags
  ],
  ['study update', 'Edit one indicator by ID.', ['id', 'expected-layout'], patchFlags],
  ['study remove', 'Remove one indicator by ID.', ['id', 'expected-layout'], []],
  [
    'study values',
    'Read exact live or frozen plot values by indicator ID.',
    ['id'],
    ['revision', 'from', 'to', 'tail']
  ],
  ['template list', 'List named indicator layouts saved in this workspace.', [], []],
  [
    'template save',
    'Save this chart’s indicators under a new name.',
    ['name', 'expected-layout'],
    []
  ],
  [
    'template apply',
    'Replace the chart’s indicators in one operation.',
    ['name', 'expected-layout'],
    ['expected-templates']
  ],
  [
    'template delete',
    'Delete a named indicator layout.',
    ['name', 'expected-layout'],
    ['expected-templates']
  ]
] as const

function studyCommand([
  path,
  summary,
  required,
  optional
]: (typeof studyCommands)[number]): CommandSpec {
  const object = path.startsWith('script ')
    ? ['script preview', 'script attach', 'script revise'].includes(path)
    : path !== 'study catalog' && path !== 'template list'
  const values = ['workspace', ...(object ? ['object'] : []), ...required, ...optional]
  return {
    path: ['chart', ...path.split(' ')],
    summary,
    usage: [
      'loupist chart',
      path,
      ...(object ? ['--object <id>'] : []),
      ...required.map((key) => `--${key} <value>`),
      ...optional.map((key) => `[--${key} <value>]`),
      '[--workspace <id>] [--json]'
    ].join(' '),
    notes: [
      'Read layoutRevision with chart study list before editing. See loupist skills get loupist-chart for JSON inputs and examples.'
    ],
    allowedFlags: [...CLI_GLOBAL_FLAGS, ...values],
    valueFlags: values,
    destructive:
      path === 'script put' ||
      path === 'script restore' ||
      path === 'script delete' ||
      required.some((flag) => flag === 'expected-layout')
  }
}

const chartHelp: Record<string, string> = {
  list: 'List saved charts with source, barCount, hasSelection, selectionId, mode, timeframe, symbol, price, cursor and linked My code ID.',
  open: 'Request a chart beside the active group or a selected session. Check placement to see whether it opened or was reused.',
  rename: 'Change the display name. Links, Watchlist IDs and pinned citations stay intact.',
  delete:
    'Delete all chart resolutions and drawings using the cursor from chart list. Citations and Watchlist entries remain. Delete charts with protected user edits in Loupist. Stop linked code first to prevent re-creation.',
  mode: 'Set live, batch or fixed. Switching away from Live disconnects the stream. Schedule periodic loads in My code for Batch.'
}

function chart(action: string, extra: string[]): CommandSpec {
  const values = ['workspace', 'object', ...extra]
  const booleanFlags = action === 'load' ? ['synthetic'] : action === 'stream' ? ['recovery'] : []
  return {
    path: ['chart', action],
    summary:
      chartHelp[action] ??
      (action === 'stream'
        ? 'Push NDJSON tick or bar frames from stdin and verify feed.seq after each line.'
        : action === 'load'
          ? 'Load ascending JSON bars from stdin, replacing only this resolution. Use distinct IDs for charts of the same --symbol. Modes are live, batch and fixed.'
          : action === 'read-selection'
            ? 'Inspect the chart, feed, latest selection and links. Pass a selection UUID for immutable replay.'
            : `Chart ${action} in this workspace.`),
    usage: [
      'loupist chart',
      action,
      action !== 'list' && action !== 'stream' && '--object <id>',
      action === 'load' && '[--synthetic]',
      ...(action === 'stream'
        ? [
            '(--object <id> --stream-id <value> [--seq <n>] [--tf <interval>] [--recovery] | --targets <json>)'
          ]
        : action === 'indicator'
          ? ['(--add <study> | --remove <study>)']
          : extra.map((f) =>
              ['stream-id', 'points', 'kind', 'source'].includes(f) ||
              ['timeframe', 'rename', 'delete', 'mode'].includes(action)
                ? `--${f} <value>`
                : `[--${f} <value>]`
            )),
      '[--workspace <id>] [--json]'
    ]
      .filter(Boolean)
      .join(' '),
    notes: [
      ...(action === 'stream'
        ? [
            'Finalize the last saved candle before appending a new one. Use --recovery only for historical backfill. Send the latest open bar or tick separately without it to resume live quotes and automations. Check feed.recovering is clear.',
            'Use --targets with a JSON map such as {"btc":{"chart":"btc","streamId":"prices","tf":"1m"},"cash":{"book":"demo","streamId":"account","marksOnly":true}}. Each line supplies target and either seq plus frames (optional recovery) or frame (portfolio.v1).',
            'Each destination has its own queue. Match replies by target and row. Check ok and result.status, retry busy rows in order and verify uncertain results before resuming. Account changes require marksOnly set to false.',
            'Pass --tf to choose a stored resolution on the first frame and guard it on later frames. Start at 1. Backfill missing bars and resume at feed.seq + 1 after chart read-selection. Use exponential backoff on disconnect.'
          ]
        : []),
      'See loupist skills get loupist-chart for data formats, examples and in-chat links.'
    ],
    allowedFlags: [...CLI_GLOBAL_FLAGS, ...values, ...booleanFlags],
    valueFlags: values,
    booleanFlags,
    destructive: !['open', 'list', 'read-selection'].includes(action)
  }
}
export const LOUPIST_COMMAND_SPECS = [
  ...workspaceCommands,
  investment('bot source list', 'List the bot’s available projects and workspaces.'),
  investment(
    'bot source set',
    'Save a source for this bot. Use --remember only for a criterion the owner asked to keep across chats.',
    'choice'
  ),
  investment('bot source clear', 'Forget this bot’s source. Keep its event rules.'),
  ...studyCommands.map(studyCommand),
  ...Object.entries(chartFlags).map(([name, flags]) => chart(name, flags)),
  investment('asset search', 'Search the cached OpenFIGI asset catalog.', 'query'),
  investment(
    'watchlist list',
    'Read each chartId, hasChart and barCount. Open chartLink only for a populated chart.'
  ),
  investment('watchlist add', 'Add a listing FIGI or a manual name.', 'name', true),
  investment('watchlist remove', 'Remove one entry by row ID.', 'id', true),
  spec(
    'execution agent call',
    'Send one request to an existing chat. Read JSON from stdin.',
    ['request-id', 'mode'],
    true
  ),
  spec('execution run show', 'Look up a receipt by request or run ID.', ['request-id', 'run']),
  spec('execution run wait', 'Wait up to 60 seconds for a recorded turn.', ['run', 'timeout']),
  spec('execution run results', 'Read a verified typed answer.', ['run']),
  spec(
    'execution run claim',
    'Claim a verified answer once using its original request ID.',
    ['run', 'request-id'],
    true
  ),
  spec(
    'execution run cancel',
    'Stop a verified running turn using a new request ID.',
    ['run', 'request-id', 'revision'],
    true
  )
]
