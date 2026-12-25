import type { OpenWorkspaceObjectResult } from './chart-placement'
import type { ChartResult, ChartNotice, QuoteBasis, QuoteSession } from './chart'
import type { ChartRequest, Timeframe } from './rpc-contract/chart-params'
import type { CatalogAsset } from './asset-catalog'
import type { AssetSelection } from './asset-selection'

export type ObjectRef<K extends 'chart' | 'watchlist' = 'watchlist'> = { kind: K; id: string }
export type WatchChange = {
  cursor: number
  objectRef: ObjectRef
  revision: number
  requestId: string
}
export type WatchTarget = { workspace: string; host?: string }

export type AssetFields = { name: string; ticker?: string; market: string; currency: string }
export type AssetMatch = { candidate: CatalogAsset; token: string; stale: boolean }
export type WatchQuote = {
  source: 'chart' | 'portfolio'
  price: number
  changePercent?: number
  currency?: string
  observedMs: number
  basis?: QuoteBasis
  session?: QuoteSession
  period?: Timeframe
  stale?: boolean
}
export type QuoteSnapshot = { version: number; quotes: Record<string, WatchQuote> }
export type WatchEntry = {
  quote?: WatchQuote
  id: string
  refreshDue?: boolean
  selection?: AssetSelection
  asset: AssetFields & { candidate?: CatalogAsset }
  status: 'manual' | 'current' | 'stale' | 'changed' | 'missing'
}
export type AssetRequest =
  | { action: 'open'; target: WatchTarget }
  | { action: 'read' | 'close'; grantId: string }
  | { action: 'search'; grantId: string; query: string; limit?: number }
  | { action: 'reuse'; grantId: string; id: string; revision: string }
  | {
      action: 'save'
      expectedRevision: number
      grantId: string
      entry: AssetFields
      updateId?: string
      token?: string
    }
  | { action: 'remove'; expectedRevision: number; grantId: string; id: string }

export type AssetReply =
  | (WatchChange & {
      action: 'list'
      grantId: string
      entries: WatchEntry[]
      quoteVersion?: number
      reused?: { id: string; token: string }
    })
  | {
      action: 'matches'
      grantId: string
      matches: AssetMatch[]
      lookup?: string
      issuers?: readonly {
        issuerId: string
        lei?: string
        name: string
        ticker: string
        mic: string
      }[]
    }
  | { action: 'changed' | 'unavailable'; grantId: string }

export type DesktopAssets = {
  chart: (request: ChartRequest) => Promise<ChartResult & { scopeKey: string }>
  replyChartPlacement: (requestId: string, result: OpenWorkspaceObjectResult) => void
  onChartChanged: (listener: (notice: ChartNotice) => void) => () => void
  request: (
    command: AssetRequest | { action: 'cancelOpen'; attempt: string },
    attempt?: string
  ) => Promise<AssetReply | null>
  onQuotes?: (listener: (update: QuoteSnapshot & { grantId: string }) => void) => () => void
  onChanged: (listener: (change: WatchChange) => void) => () => void
  onRevoked: (listener: (grantId: string) => void) => () => void
}
