import { randomUUID } from 'node:crypto'
import {
  InvestmentParams,
  type InvestmentRequest
} from '../../shared/rpc-contract/investment-params'
import { workspaceSelector } from './selector'
import type { CommandHandler } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'
import { getOptionalStringFlagAllowingEmpty, getRequiredStringFlag } from '../arguments/flags'
import { writeStdoutLine } from '../output/stdout-line'

function investment(action: InvestmentRequest['action']): CommandHandler {
  return async ({ client, flags, cwd, json }) => {
    const workspace = flags.get('workspace')
    const revision = flags.get('expected-revision')
    const params = InvestmentParams.safeParse(
      action === 'search'
        ? {
            action,
            query: flags.get('query'),
            market: flags.get('market'),
            currency: flags.get('currency'),
            lookup: flags.get('lookup'),
            ...(typeof workspace === 'string'
              ? { selector: await workspaceSelector(workspace, cwd, client) }
              : {})
          }
        : {
            action,
            selector: await workspaceSelector(
              typeof workspace === 'string' ? workspace : undefined,
              cwd,
              client
            ),
            ...(action === 'list'
              ? {}
              : {
                  requestId: randomUUID(),
                  expectedRevision:
                    revision === undefined
                      ? undefined
                      : typeof revision === 'string' && /^(0|[1-9][0-9]*)$/.test(revision)
                        ? Number(revision)
                        : null,
                  ...(action === 'add'
                    ? {
                        name: flags.get('name') ?? flags.get('ticker'),
                        ticker: flags.get('ticker'),
                        lookup: flags.get('lookup'),
                        updateId: flags.get('update-id'),
                        market: flags.get('market'),
                        currency: flags.get('currency')
                      }
                    : { id: flags.get('id') })
                })
          }
    )
    if (!params.success) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Invalid investment arguments. Check the command help.'
      )
    }
    const result = await client.call('investment.command', params.data)
    writeStdoutLine(JSON.stringify(result, null, json ? undefined : 2))
  }
}

function source(action: 'source-list' | 'source-set' | 'source-clear'): CommandHandler {
  return async ({ client, flags, json }) => {
    const request =
      action === 'source-set'
        ? {
            action,
            choice: getRequiredStringFlag(flags, 'choice'),
            remember: getOptionalStringFlagAllowingEmpty(flags, 'remember')
          }
        : { action }
    const result = await client.call('investment.command', request)
    writeStdoutLine(JSON.stringify(result, null, json ? undefined : 2))
  }
}

export const assetHandlers: Record<string, CommandHandler> = {
  'bot source list': source('source-list'),
  'bot source set': source('source-set'),
  'bot source clear': source('source-clear'),
  'asset search': investment('search'),
  'watchlist list': investment('list'),
  'watchlist add': investment('add'),
  'watchlist remove': investment('remove')
}
