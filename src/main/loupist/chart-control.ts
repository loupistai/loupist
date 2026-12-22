import type { MarketReader } from './bot-market-read'
import type { ChartRequest } from '../../shared/rpc-contract/chart-params'
import { requireThat } from './contract'
import { chartReceipt, type ChartReply } from './chart-receipt'

type Handler = (
  request: ChartRequest,
  attached: () => boolean,
  reader?: MarketReader,
  signal?: AbortSignal
) => Promise<ChartReply>
let current: Handler | undefined
export function registerChartControl(handler: Handler) {
  current = handler
  return () => {
    if (current === handler) {
      current = undefined
    }
  }
}
export async function runChartRequest(
  request: ChartRequest,
  attached = () => true,
  reader?: MarketReader,
  signal?: AbortSignal
) {
  requireThat(current, 'Desktop chart service unavailable or unauthorized')
  const result = await current(request, attached, reader, signal)
  const receipt = result.receipt ?? chartReceipt(result, request.command)
  return reader && !reader.workspaceId && !reader.source && 'link' in receipt
    ? { ...receipt, link: undefined, selectionLink: undefined }
    : receipt
}
