import type { Position, PortfolioFrame } from '../rpc-contract/loupist-params'
export type BookInfo = {
  book: string
  name: string
  mode: 'live' | 'paper'
  revision: number
  observedUs: number
  committedUs?: number
  stream: string
  seq: number
  stale: boolean
  deleted?: boolean
  undoRevision?: number
}
export type Book = BookInfo & {
  positions: Position[]
}
export type PortfolioCommit = BookInfo & {
  requestId: string
  action: 'create' | 'rename' | 'delete' | 'undo' | 'snapshot' | 'delta' | 'legacy'
  upserts: number
  removed: number
  revertedRevision?: number
}
export type PortfolioHistory = { cursor: number; history: PortfolioCommit[] }
export type PortfolioTotal = {
  currency: string | null
  unit: string
  amount: { value: string; scale: number }
  count: number
}
export type PortfolioSummary = BookInfo & {
  positionCount: number
  valuation: PortfolioTotal[]
  unrealizedPnl: PortfolioTotal[]
}
export type PortfolioSummaryResult = { cursor: number; summary: PortfolioSummary[] }
export type Proposal = {
  id: string
  frame: PortfolioFrame
  digest: string
  before: Position[]
  after: Position[]
  expires: number
  undo?: boolean
  supersededBy?: number
  reason?: 'book_advanced'
}
export type PortfolioReceipt = {
  requestId: string
  revision: number
  cursor: number
  objectRef: string
  mode?: BookInfo['mode']
  status: 'committed' | 'proposed' | 'discarded' | 'approval_required' | 'resnapshot_required'
  committedUs?: number
  reason?:
    | 'initial_snapshot_required'
    | 'stream_mismatch'
    | 'sequence_gap'
    | 'stale_book'
    | 'timestamp_regression'
  currentRevision?: number
  currentStream?: string
  currentSeq?: number
  expectedKind?: 'snapshot'
  proposalId?: string
  proposalStatus?: 'pending' | 'superseded' | 'closed'
}
export type PortfolioSnapshot = {
  books: Book[]
  deletedBooks: BookInfo[]
  pending: Proposal[]
  superseded?: Proposal[]
  cursor: number
  receipt?: PortfolioReceipt
}
