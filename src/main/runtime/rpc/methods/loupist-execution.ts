import { workspaceMethods } from '../../../loupist/rpc'
import { ChartParams } from '../../../../shared/rpc-contract/chart-params'
import { runChartRequest } from '../../../loupist/chart-control'
import { InvestmentCommandParams } from '../../../../shared/rpc-contract/investment-params'
import { updateBotSource } from '../../../loupist/bot-source'
import { runInvestmentRequest } from '../../../loupist/watchlist-control'
import { LoupistExecutionParams } from '../../../../shared/rpc-contract/loupist-execution-params'
import { executeNative } from '../../../loupist/native-host'
import { marketReader } from '../../../loupist/bot-market-read'
import { defineMethod } from '../core'

export const LOUPIST_EXECUTION_METHODS = [
  ...workspaceMethods,
  defineMethod({
    name: 'investment.chart',
    permission: 'workspace',
    share: 'not-shared',
    params: ChartParams,
    handler: async (request, ctx) => {
      const reader = await marketReader(ctx, request)
      return runChartRequest(request, reader?.current, reader, ctx.signal)
    }
  }),
  defineMethod({
    name: 'investment.command',
    permission: 'workspace',
    share: 'not-shared',
    params: InvestmentCommandParams,
    handler: async (request, ctx) => {
      const reader = await marketReader(ctx, request)
      if (
        request.action === 'source-list' ||
        request.action === 'source-set' ||
        request.action === 'source-clear'
      ) {
        return updateBotSource(request, ctx, reader && 'bot' in reader ? reader : undefined)
      }
      const ownerAdd =
        request.action === 'add' && (!ctx.orchestrationCaller || reader?.direct === true)
      return runInvestmentRequest(request, reader, ownerAdd, ctx.signal)
    }
  }),
  defineMethod({
    name: 'loupist.execution',
    permission: 'workspace',
    share: 'not-shared',
    params: LoupistExecutionParams,
    handler: async (request, ctx) => {
      try {
        return await executeNative(ctx, request)
      } catch (error) {
        const safe = [
          'denied',
          'conflict',
          'stale',
          'not_cancellable',
          'expired',
          'unavailable',
          'unverified',
          'mismatch'
        ]
        const reason =
          error instanceof Error && safe.includes(error.message) ? error.message : 'unavailable'
        throw new Error(`Loupist execution ${reason}`)
      }
    }
  })
]
