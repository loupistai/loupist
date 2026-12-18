import { createHash } from 'node:crypto'
import type {
  PortfolioReceipt,
  PortfolioSnapshot,
  PortfolioSummaryResult,
  PortfolioHistory
} from '../../shared/loupist/portfolio'
import { portfolioContracts } from '../../shared/portfolio/contracts'
import type { PortfolioRequest } from '../../shared/rpc-contract/loupist-params'
import { getRequiredStringFlag } from '../arguments/flags'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'

function initialCash(flags: HandlerContext['flags']) {
  if (!flags.has('cash') && !flags.has('currency')) {
    return
  }
  const value = getRequiredStringFlag(flags, 'cash')
  const currency = getRequiredStringFlag(flags, 'currency')
  const amount = { value, scale: value.split('.')[1]?.length ?? 0 }
  const contracts = portfolioContracts()
  if (
    !contracts.decimal.safeParse(amount).success ||
    !contracts.currency.safeParse(currency).success
  ) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Use a decimal amount for --cash and an uppercase code for --currency, such as USD.'
    )
  }
  return { currency, amount }
}

export async function submitPortfolio(
  { client, flags }: HandlerContext,
  request: PortfolioRequest
) {
  const cash = request.action === 'create' && initialCash(flags)
  const response = await client.call<
    PortfolioReceipt | PortfolioSnapshot | PortfolioSummaryResult | PortfolioHistory
  >('investment.portfolio', request)
  const result = response.result
  if (!('status' in result)) {
    return response
  }
  if (result.status === 'resnapshot_required') {
    throw new RuntimeClientError(
      'resnapshot_required',
      'Read the current book, then send a complete snapshot with a new request ID, a new stream and seq 1. Omitted positions will be removed.',
      result
    )
  }
  if (!cash || request.action !== 'create' || result.status !== 'committed') {
    return response
  }
  const created = result
  const { amount, currency } = cash
  // Keep the child frame byte-identical across retries, including its observation time.
  const observedUs = created.committedUs ?? Date.now() * 1000
  const id = `cash-${createHash('sha256').update(request.requestId).digest('hex')}`
  try {
    const funded = await client.call<PortfolioReceipt>('investment.portfolio', {
      selector: request.selector,
      action: 'ingest',
      requestId: id,
      frame: {
        schema: 'portfolio.v1',
        book: request.book,
        stream: id,
        seq: 1,
        baseRevision: created.revision,
        observedUs,
        kind: 'snapshot',
        complete: true,
        holdings: [
          {
            positionId: `cash-${currency}`,
            name: currency,
            unit: currency,
            isCash: true,
            currency,
            quantity: amount,
            valuation: { amount, unit: currency, currency, observedUs }
          }
        ]
      }
    })
    if (funded.result.status === 'committed') {
      return { ...funded, result: { ...funded.result, created } }
    }
    throw new RuntimeClientError(funded.result.status, 'Cash snapshot refused.', funded.result)
  } catch (error) {
    throw new RuntimeClientError(
      error instanceof RuntimeClientError ? error.code : 'cash_unconfirmed',
      'The book was created. Check its holdings and the cash receipt before retrying.',
      {
        created,
        cashRequestId: id,
        receipt: error instanceof RuntimeClientError ? error.data : undefined
      }
    )
  }
}
