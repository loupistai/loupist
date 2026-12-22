import type { ExecutionRequest } from '../../shared/rpc-contract/loupist-execution-params'
import type { Run } from './receipts'
import type { Evidence } from './turns'

export type Operation =
  | { kind: 'read'; query: { runId: string } | { requestId: string } }
  | { kind: 'reserve'; run: Run }
  | { kind: 'submitted'; runId: string; status: 'unknown' | 'queued' | 'submitted' | 'failed' }
  | { kind: 'stop'; runId: string; stop: NonNullable<Run['stop']>; evidence: Evidence }
  | { kind: 'interrupted'; runId: string; operationId: string; refused: boolean }
  | {
      kind: 'observe'
      runId: string
      revision: number
      evidence?: Evidence
      request: Exclude<ExecutionRequest, { action: 'call' }>
    }

export type ReceiptRequest = {
  id: number
  scope: string
  sessionId: string
  agent: string
  epoch: string
  fence: number
  op: Operation
}

export type Decision = { run: Run; reserved?: true; result?: Run['result'] }
export type OwnerRequest = ReceiptRequest | { id: number; close: true }
export type ReceiptReply =
  | { id: number; value: Decision }
  | { id: number; error: string }
  | { id: number; closed: true }

export function pending(run: Run) {
  return [
    'unknown',
    'submitted',
    'queued',
    'running',
    'awaiting_confirmation',
    'cancel_requested'
  ].includes(run.status)
}
