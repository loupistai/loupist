import type { HandlerGroup } from '../dispatch/handler-group-manifest'
import { workspaceCommands } from '../specs/loupist'
import { LOUPIST_COMMAND_SPECS } from '../specs/loupist-investment'

function keys(...domains: string[]) {
  return LOUPIST_COMMAND_SPECS.filter(({ path }) => domains.includes(path[0])).map(({ path }) =>
    path.join(' ')
  )
}

export const LOUPIST_HANDLER_GROUPS: readonly HandlerGroup[] = [
  {
    name: 'loupist-execution',
    keys: keys('execution'),
    load: async () => (await import('./execution.js')).executionHandlers
  },
  {
    name: 'loupist-assets',
    keys: keys('bot', 'asset', 'watchlist'),
    load: async () => (await import('./assets.js')).assetHandlers
  },
  {
    name: 'loupist-chart',
    keys: keys('chart'),
    load: async () => (await import('./chart.js')).chartHandlers
  },
  {
    name: 'loupist-workspace',
    keys: workspaceCommands.map(({ path }) => path.join(' ')),
    load: async () => (await import('./workspace.js')).workspaceHandlers
  }
]
