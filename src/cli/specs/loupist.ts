import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import { wikiCommands } from './lens'

import { summary, ingestNotes } from './loupist-help'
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
    ...(path === 'knowledge ingest' ? ['enrich'] : []),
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
          ...(path === 'knowledge ingest'
            ? [
                ...ingestNotes,
                'Use --enrich for optional background OpenFIGI mapping of public identifiers on direct imports.'
              ]
            : []),
          ...(verb === 'extract'
            ? [
                'Pipe plain UTF-8 text up to 16 KiB. Provide a public source URL, title, publisher and YYYY-MM-DD publication date when known. Use the speaking organization as publisher for official first-person releases.',
                'Outside a chat, a configured model processes a passage up to 1 KiB. Configuration changes require owner approval.'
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
      'merge',
      'split',
      'supersede',
      'restore',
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
  command('knowledge signal add', [], undefined, true),
  command('knowledge signal list'),
  command('knowledge recall', ['library'], 'query'),
  command('knowledge record', [], undefined, true),
  command('knowledge ingest', ['title', 'url', 'publisher'], undefined, true),
  command('world identity merge', [], undefined, true),
  command('world identity split', [], undefined, true),
  command('world identity undo', [], undefined, true),
  command('world identity list-duplicates'),
  command('world claim supersede', [], undefined, true),
  command('world restore', ['expected-revision'], 'ref'),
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
