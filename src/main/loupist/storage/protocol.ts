import type { LensProof } from '../lens-wiki/access'
import type { IssuerEntry } from '../asset-cache/issuer-lookup'
import type { HealthSignal } from '../../../shared/loupist/curation-signals'
import type { SignalWork } from '../curation/queue'
import type { SerializedDomainError } from '../../../shared/loupist/domain-error'
import type {
  Operation as AssetOperation,
  Stored,
  CacheRead,
  LocalHint
} from '../asset-cache/store'
import type { Begin, KnowledgeResult, Provision } from '../knowledge-operations'
import type { LensWork } from '../lens-wiki/worker'
import type { PortfolioRequest } from '../../../shared/rpc-contract/loupist-params'
import type {
  PortfolioHistory,
  PortfolioSummaryResult,
  PortfolioReceipt,
  PortfolioSnapshot,
  Proposal
} from '../../../shared/loupist/portfolio'
import type { Authority } from '../portfolio/books'
import type { SignalResult, SignalSnapshot } from '../chart-signals'
import type { ChartReply } from '../chart-receipt'
import type { ChartRequest } from '../../../shared/rpc-contract/chart-params'

export const recordFamilies = [
  'chart_templates',
  'chart_scripts',
  'watch',
  'saved',
  'views',
  'world_imports',
  'research',
  'programs',
  'project_data',
  'chat_knowledge'
] as const
export type Family = (typeof recordFamilies)[number]
export type Row = { family: Family; scope: string }
export type Version = { body: Uint8Array | null; version: number }
export type BooksOperation = {
  op: 'books'
  scope: string
  request: PortfolioRequest
  policy: Omit<Authority, 'current' | 'signal'>
}
export type BooksResult = {
  newPositionAt?: number
  result:
    | PortfolioSnapshot
    | PortfolioHistory
    | PortfolioSummaryResult
    | (PortfolioReceipt & { proposal?: Proposal })
  change?: PortfolioReceipt
}
export type Operation =
  | { op: 'curation'; input: SignalWork }
  | { op: 'assets'; input: AssetOperation }
  | { op: 'knowledge'; provision: Provision; turn: Omit<Begin, 'revoked'> }
  | { op: 'releaseKnowledge' }
  | { op: 'lens'; work: LensWork; approval?: string | null }
  | { op: 'verifyLens'; provision: Provision; proof: LensProof }
  | { op: 'chartSignalsWarm' }
  | { op: 'chartSignals'; scope: string; snapshot: SignalSnapshot }
  | { op: 'programWorkspaces'; backgroundOnly?: boolean }
  | { op: 'watchCharts'; scope: string; ids: string[] }
  | BooksOperation
  | { op: 'close' }
  | {
      op: 'chart'
      scope: string
      request: ChartRequest
      author: 'user' | 'agent'
    }
  | (Row & { op: 'read' })
  | (Row & {
      op: 'write'
      expected: number
      body: Uint8Array
      guard?: Row & { version: number }
    })
export type Request = { id: number; cancelled?: Int32Array } & Operation
export type Reply = {
  signals?: HealthSignal[]
  lens?: unknown
  challenge?: { hash: string; proof: LensProof }
  approved?: boolean
  id: number
  knowledge?: KnowledgeResult
  assets?: {
    issuers?: Map<string, IssuerEntry>
    hints?: LocalHint[]
    retryAt?: number
    rows: Stored[]
    batch: CacheRead[] | undefined
  }
  error?: SerializedDomainError
  row?: Version
  chart?: ChartReply
  computed?: SignalResult
  workspaces?: { workspace: string; scope: string }[]
  books?: BooksResult
}
