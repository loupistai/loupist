import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'

export function investment(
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
    ...(path === 'watchlist add'
      ? ['market', 'currency', 'ticker', 'lookup', 'update-id']
      : path === 'asset search'
        ? ['workspace', 'market', 'currency', 'lookup']
        : []),
    ...(write ? ['expected-revision'] : [])
  ]
  return {
    path: path.split(' '),
    summary,
    usage: [
      'loupist',
      path,
      path === 'watchlist add' ? '[<name>]' : positional && `<${positional}>`,
      workspace && '[--workspace <id>]',
      path === 'bot source set' && '[--remember <criterion>]',
      path === 'watchlist add' &&
        '[--ticker <symbol>] [--market <venue>] [--currency <unit>] [--lookup ticker] [--update-id <row>]',
      path === 'asset search' &&
        '[--lookup ticker|isin|figi|english-name] [--market <venue>] [--currency <unit>] [--workspace <id>]',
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
