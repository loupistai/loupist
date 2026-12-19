import type { PortfolioRequest } from '../../../shared/rpc-contract/loupist-params'
import type { PortfolioReceipt } from '../../../shared/loupist/portfolio'
import type { StorageClient } from '../storage/client'

export type Authority = {
  current: () => boolean
  signal: AbortSignal
  workspace?: string
}

export async function portfolio(
  storage: StorageClient,
  scope: string,
  req: PortfolioRequest,
  auth: Authority,
  notify: (receipt: PortfolioReceipt, newPositionAt?: number) => void
) {
  const { signal, current, ...policy } = auth
  const { result, change, newPositionAt } = await storage.books(scope, req, policy, current, signal)
  if (change) {
    notify(change, newPositionAt)
  }
  return result
}
