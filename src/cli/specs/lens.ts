import { CLI_GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import type { CommandSpec } from '../discovery/command-spec'

type WikiCommand = {
  summary: string
  positional?: 'id' | 'query' | 'file'
  values?: string[]
  stdin?: boolean
  revision?: boolean
  write?: boolean
}

const definitions: Record<string, WikiCommand> = {
  'lens status': { summary: 'Check this project’s research wiki.' },
  'lens list': {
    summary: 'List research pages in this project.',
    values: ['kind', 'tag', 'limit']
  },
  'lens search': {
    summary: 'Find research pages by text.',
    positional: 'query',
    values: ['limit']
  },
  'lens page show': {
    summary: 'Read a research page and its evidence.',
    positional: 'id',
    values: ['offset', 'limit']
  },
  'lens suggestion list': {
    summary: 'Preview pending edits without private notes.',
    values: ['page', 'offset', 'limit']
  },
  'lens suggestion resolve': {
    summary: 'Accept or dismiss a pending edit at the current revision in direct owner chat.',
    positional: 'id',
    stdin: true,
    revision: true,
    write: true
  },
  'lens backlinks': { summary: 'List pages linking to this page.', positional: 'id' },
  'lens page create': {
    summary: 'Create a Markdown research page from a JSON draft.',
    stdin: true,
    write: true
  },
  'lens page patch': {
    summary: 'Merge a JSON section edit, staging conflicts for review.',
    positional: 'id',
    stdin: true,
    revision: true,
    write: true
  },
  'lens lint': {
    summary: 'List broken links, missing citations, long pages and duplicate entities locally.'
  },
  'lens page merge': {
    summary:
      'Merge public sections from a page. Pipe source and sourceRevision. Private notes stay on each page.',
    positional: 'id',
    revision: true,
    stdin: true,
    write: true
  },
  'lens page split': {
    summary: 'Move a public section to a new page. Pipe heading, id and title.',
    positional: 'id',
    revision: true,
    stdin: true,
    write: true
  },
  'lens page undo': {
    summary: 'Restore the preceding public revision, keeping current private notes.',
    positional: 'id',
    revision: true,
    write: true
  },
  'lens tx undo': {
    summary: 'Undo the pages changed by a transaction when their heads still match.',
    positional: 'id',
    write: true
  },
  'lens page archive': {
    summary: 'Archive a page at its expected revision.',
    positional: 'id',
    revision: true,
    write: true
  },
  'lens evolution add': {
    summary: 'Record a change in perspective and its sources.',
    positional: 'id',
    stdin: true,
    write: true
  },
  'lens forecast history': {
    summary:
      'Read past estimates, linked outcomes and possible explanations. Filter by exact target or recorded time.',
    positional: 'id',
    values: ['as-of', 'target', 'limit']
  },
  'lens check list': { summary: 'List deterministic checks.', values: ['page'] },
  'lens check evaluate': { summary: 'Evaluate checks without a model.', values: ['page'] },
  'lens check upsert': {
    summary: 'Save a user-specified check on a page.',
    positional: 'id',
    stdin: true,
    write: true
  },
  'lens check remove': { summary: 'Remove a check by its ID.', positional: 'id', write: true },
  'lens compare': {
    summary: 'Compare peer figures for exact periods or opt into latest periods.',
    values: ['page', 'mode'],
    stdin: true
  },
  'lens rules get': { summary: 'Read My Rules and their current revision.' },
  'lens rules set': {
    summary: 'Change My Rules on explicit user instruction.',
    stdin: true,
    write: true
  },
  'lens rules toggle': {
    summary: 'Turn My Rules on or off on explicit user instruction.',
    stdin: true,
    write: true
  },
  'lens export': {
    summary: 'Write an eligible Lens bundle without private notes, history or My Rules.',
    values: ['out'],
    write: true
  },
  'lens import': {
    summary: 'Import a local Lens bundle as untrusted data.',
    positional: 'file',
    write: true
  },
  'world export': {
    summary: 'Write eligible World records to a portable bundle.',
    values: ['out'],
    write: true
  },
  'world imports': { summary: 'List imported World bundle hashes and record counts.' },
  'world import': {
    summary: 'Import a local World bundle as unverified evidence.',
    positional: 'file',
    write: true
  }
}

export const wikiCommands: CommandSpec[] = Object.entries(definitions).map(([path, spec]) => {
  const positionalArgs = spec.positional ? [spec.positional] : []
  const values = spec.values ?? []
  const booleanFlags = spec.stdin ? ['stdin'] : path === 'lens forecast history' ? ['brief'] : []
  if (path.endsWith(' import')) {
    booleanFlags.push('preview')
  }
  if (path === 'lens page show') {
    booleanFlags.push('history')
  }
  if (path === 'lens compare') {
    booleanFlags.push('discover')
  }
  const valueFlags = [
    'workspace',
    ...positionalArgs,
    ...values,
    ...(spec.revision ? ['expected-revision'] : [])
  ]
  return {
    path: path.split(' '),
    summary: spec.summary,
    positionalArgs,
    valueFlags,
    booleanFlags,
    allowedFlags: [...CLI_GLOBAL_FLAGS, ...valueFlags, ...booleanFlags],
    destructive: !!spec.write,
    usage: [
      'loupist',
      path,
      path.endsWith(' import') && '[--preview]',
      spec.positional && `<${spec.positional}>`,
      spec.revision && '--expected-revision <number>',
      path === 'lens forecast history' && '[--brief]',
      path === 'lens compare' && '[--discover]',
      path === 'lens page show' && '[--history]',
      ...values.map((name) => (name === 'out' ? '--out <file>' : `[--${name} <value>]`)),
      spec.stdin && (path === 'lens compare' ? '[--stdin]' : '--stdin'),
      '[--workspace <id>] [--json]'
    ]
      .filter(Boolean)
      .join(' '),
    notes: [
      ...(path === 'lens compare'
        ? [
            'Provide --page to use saved peers and checks, or --stdin with peers and dimensions. Use --discover with --page to find available measurements.'
          ]
        : []),
      'See loupist skills get loupist-research for page, check and My Rules JSON.'
    ]
  }
})
