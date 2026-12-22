import type {
  AgentJournalMessageItem,
  AgentJournalSnapshot
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { isRootAgentJournalItem } from '../../shared/agent-session/journal/agent-session-journal-producer'
import {
  readAgentJournalTurn,
  readAgentJournalTurnOutcome
} from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import {
  agentSessionSendBodyFingerprint,
  structuredAgentSessionMessageSendMutation,
  structuredAgentSessionSendBody
} from '../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { structuredAgentSessionSendTurn } from '../../shared/structured-agent-session-send-turn'
import { mintAgentSessionOperationId } from '../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'
import type { Call } from '../../shared/rpc-contract/loupist-execution-params'
import type { AgentSessionCancelOutcome } from '../native-chat/agent-session-wire/providers/structured-agent-session-adapter-stop'
import { key, parseResult, requireThat } from './contract'
import type { Run } from './receipts'

export function prepareTurn(
  call: Call,
  runId: string,
  epoch: string,
  fence: number
): { body: AgentJournalMessageItem; chat: Run['chat'] } {
  const { sessionId } = call
  const operationId = mintAgentSessionOperationId(Date.now())
  const text =
    call.mode === 'dispatch'
      ? call.input
      : [
          call.input,
          'Return only a single JSON object in the final assistant message, without Markdown.',
          `Set type to "loupist.result", version to 1 and runId to "${runId}".`,
          'Set result to an object matching this JSON Schema.',
          JSON.stringify(call.schema)
        ].join('\n')
  const body: AgentJournalMessageItem = structuredAgentSessionSendBody(text, [])
  const mutation = structuredAgentSessionMessageSendMutation({
    sessionId,
    clientOperationId: operationId,
    expectedRuntimeFence: fence,
    body,
    delivery: 'queue-if-active'
  })
  return {
    body,
    chat: {
      sessionId,
      operationId,
      epoch,
      fence,
      fingerprint: agentSessionSendBodyFingerprint(sessionId, body),
      commandFingerprint: mutation.envelope.payloadFingerprint
    }
  }
}

export function verifyTurnInterrupt(
  agent: string,
  turnId: string,
  outcome: AgentSessionCancelOutcome
): 'requested' | 'refused' {
  if (outcome.cancelled) {
    requireThat(outcome.turnId === turnId, 'unverified')
    return 'requested'
  }
  // An SDK diagnostic alone cannot distinguish a refusal from a lost reply.
  requireThat(
    agent !== 'claude' ||
      outcome.refusal?.turnNotRunning === true ||
      outcome.refusal?.rejectedTurnId === turnId,
    'unverified'
  )
  return 'refused'
}

export type TurnObservation = {
  journal: AgentJournalSnapshot
  card: { state: string; messageId: string; body: AgentJournalMessageItem } | null
  asking(itemId: string): Promise<'permission' | 'question' | null>
}

export type Evidence = Pick<Run, 'status' | 'binding' | 'result'>

export async function verifyTurn(run: Run, observed: TurnObservation): Promise<Evidence> {
  const { sessionId, operationId, fingerprint, epoch } = run.chat
  const { journal, card } = observed
  const unverified = { status: 'unverified' } as const
  if (journal.sessionId !== sessionId || journal.cursor.epoch !== epoch) {
    return unverified
  }
  if (card) {
    return !run.binding &&
      card.state === 'waiting' &&
      card.messageId === operationId &&
      agentSessionSendBodyFingerprint(sessionId, card.body) === fingerprint
      ? { status: 'queued' }
      : unverified
  }
  const matches = journal.submissions.filter(
    (entry) => entry.clientMessageId === operationId || entry.queuedMessageId === operationId
  )
  const submission = matches[0]
  if (!submission) {
    return run.binding ? unverified : { status: 'unknown' }
  }
  // A second handoff or a recovered dispatch cannot prove a unique answer.
  if (
    matches.length !== 1 ||
    submission.payloadFingerprint !== fingerprint ||
    submission.recovered ||
    submission.notAnswered ||
    submission.fence < run.chat.fence ||
    (submission.targetSelection && submission.targetSelection.agent !== run.agent)
  ) {
    return unverified
  }
  const placed = structuredAgentSessionSendTurn(journal, {
    clientMessageId: operationId,
    fingerprint
  })
  if (placed.kind === 'pending' && !run.binding) {
    return { status: submission.dispatchState === 'unknown' ? 'unknown' : 'submitted' }
  }
  if (placed.kind === 'refused' && !run.binding) {
    return { status: 'failed' }
  }
  if (placed.kind !== 'turn' || placed.turn.steered || !placed.turn.turnId) {
    return unverified
  }
  const { turn, itemId } = placed
  if (
    journal.items.some((item) => {
      if (item.itemId === itemId || !isRootAgentJournalItem(item)) {
        return false
      }
      const other = readAgentJournalTurn(item.body)
      return (
        other &&
        (other.turnId === turn.turnId || (turn.userItemId && other.userItemId === turn.userItemId))
      )
    })
  ) {
    return unverified
  }
  const binding = {
    turnId: turn.turnId,
    itemId,
    submissionId: submission.clientMessageId,
    fence: submission.fence
  }
  if (run.binding && key('turn', run.binding) !== key('turn', binding)) {
    return unverified
  }
  const outcome = readAgentJournalTurnOutcome(turn)
  if (turn.state !== 'running') {
    if (outcome === 'cancellation') {
      return { binding, status: 'cancelled' }
    }
    if (outcome === 'failure') {
      return { binding, status: 'failed' }
    }
    if (turn.state !== 'completed' || outcome !== 'success') {
      return unverified
    }
  }
  const items = journal.items.filter(
    (i) => i.turnScope?.kind === 'turn' && i.turnScope.turnItemId === itemId
  )
  if (
    (await observed.asking(itemId)) ||
    items.some(
      ({ body }) =>
        (body.kind === 'question' || body.kind === 'approval') &&
        body.resolution.state === 'pending'
    )
  ) {
    return { binding, status: 'awaiting_confirmation' }
  }
  if (submission.dispatchState !== 'accepted') {
    return { binding, status: 'unknown' }
  }
  if (turn.state === 'running') {
    return { binding, status: 'running' }
  }
  if (!run.contract) {
    return { binding, status: 'completed' }
  }
  const last = items.findLast(
    (i) =>
      isRootAgentJournalItem(i) &&
      (i.body.kind === 'tool-call' || i.body.kind === 'diff' || i.body.kind === 'message')
  )
  const block =
    last?.body.kind === 'message' &&
    last.body.role === 'assistant' &&
    !last.shortened &&
    !last.recovered &&
    last.body.state !== 'running' &&
    last.body.blocks.length === 1
      ? last.body.blocks[0]
      : undefined
  const result =
    block?.type === 'text' ? parseResult(run.contract.schema, run.runId, block.text) : undefined
  return result ? { binding, status: 'completed', result } : { binding, status: 'invalid_result' }
}
