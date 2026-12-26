import { CHAT_KNOWLEDGE_DISABLED_ERROR } from '../../shared/rpc-contract/loupist-params'
import { hasNoEffects, isRequestUnsent } from '../runtime/connection/client-error-recovery'
import { RuntimeClientError, RuntimeRpcFailureError } from '../runtime/connection/types'
import type { ResearchClient } from './research-client'
import { prepareResearch } from './research-record-input'

type Receipt = { status: string; error?: string }

const independentFailures = new Set([
  'conflict',
  'stale',
  'invalid_relationship',
  'invalid_citation',
  'missing',
  'page_not_found',
  'lens_revision_conflict',
  'user_owned_section_protected',
  'wiki_is_not_primary_evidence',
  'section_not_unique',
  'lens_file_changed'
])

const preflightFailures = new Set([
  'invalid_argument',
  'method_not_found',
  'forbidden',
  'unauthorized',
  'request_too_large',
  'runtime_busy',
  'runtime_access_denied',
  'session_caller_missing',
  'selector_not_found',
  'selector_ambiguous'
])

const writeRefusals = new Set([
  CHAT_KNOWLEDGE_DISABLED_ERROR,
  'disabled',
  'missing-binary',
  'setup-required',
  'unsupported_host',
  'too_many_pending',
  'frame_too_large',
  'invalid_lens_request',
  'invalid_proposal',
  'invalid_request'
])

// A generic RPC failure can also arrive after the storage worker committed.
function refusal(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return
  }
  if (error instanceof RuntimeClientError) {
    if (isRequestUnsent(error) || hasNoEffects(error.data) || preflightFailures.has(error.code)) {
      return error instanceof RuntimeRpcFailureError ? error.message || error.code : error.code
    }
    if (writeRefusals.has(error.code)) {
      return error.code
    }
  } else if (error.message === 'runtime_unavailable') {
    return error.message
  }
  return writeRefusals.has(error.message) ? error.message : undefined
}

export async function recordResearch(
  client: ResearchClient,
  selector: string,
  requestId: string,
  input: string
) {
  const { page, proposals, ingestRequest, citationIds, sharedEvidence } = prepareResearch(
    selector,
    requestId,
    input
  )
  let stopped = false
  let attempted = false
  const save = async (action: () => Promise<{ result: Receipt }>): Promise<Receipt> => {
    if (stopped) {
      return { status: 'skipped' }
    }
    const first = !attempted
    attempted = true
    try {
      return (await action()).result
    } catch (error) {
      if (error instanceof RuntimeClientError && independentFailures.has(error.code)) {
        return { status: 'error', error: error.code }
      }
      if (error instanceof Error && independentFailures.has(error.message)) {
        return { status: 'error', error: error.message }
      }
      stopped = true
      const reason = refusal(error)
      if (first && reason) {
        throw error
      }
      const denied = error instanceof Error && error.message === 'denied'
      return { status: 'error', error: reason ?? (denied ? 'denied' : 'unconfirmed') }
    }
  }
  const receipt = page && (await save(() => client.call<Receipt>('investment.lens', page)))
  const lens =
    receipt && citationIds && ['saved', 'unchanged'].includes(receipt.status)
      ? { ...receipt, citationIds }
      : receipt
  // A refused Lens passage cannot serve as primary evidence in the same World write.
  const disputed = receipt?.error === 'wiki_is_not_primary_evidence' ? sharedEvidence : undefined
  const figures =
    ingestRequest &&
    (disputed?.figures
      ? { status: 'skipped' }
      : await save(() => client.call<Receipt>('investment.knowledge', ingestRequest)))
  const world: Receipt[] = []
  for (const [index, proposal] of proposals.entries()) {
    world.push(
      disputed?.world[index]
        ? { status: 'skipped' }
        : await save(() => client.call<Receipt>('investment.knowledge', proposal))
    )
  }
  const figuresCommitted = !!figures && figures.status === 'committed'
  const figuresSkipped = figures?.status === 'skipped'
  const committed = {
    lens: !!lens && ['saved', 'unchanged'].includes(lens.status),
    world: world.filter((r) => r.status === 'committed').length,
    ...(ingestRequest && { figures: Number(figuresCommitted) })
  }
  const skipped = {
    world: world.filter((r) => r.status === 'skipped').length,
    ...(ingestRequest && { figures: Number(figuresSkipped) })
  }
  const summary = {
    requested: {
      lens: !!page,
      world: proposals.length,
      ...(ingestRequest && { figures: 1 })
    },
    committed,
    failed: {
      lens: Number(!!page && !committed.lens),
      world: world.length - skipped.world - committed.world,
      ...(ingestRequest && { figures: Number(!figuresCommitted && !figuresSkipped) })
    },
    skipped
  }
  const complete =
    (!page || committed.lens) &&
    committed.world === world.length &&
    (!ingestRequest || figuresCommitted)
  const status = complete
    ? 'complete'
    : committed.lens || committed.world || figuresCommitted
      ? 'partial'
      : 'failed'
  return {
    status,
    requestId,
    lens,
    world,
    ...(figures && { figures }),
    summary,
    worldOmitted: world.length === 0 && !ingestRequest
  }
}
