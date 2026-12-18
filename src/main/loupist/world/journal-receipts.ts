import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { WorldEdit } from '../../../shared/world-editor'
import { key, requireThat } from '../contract'
import type { replay } from './history'
import type { AuthorResult, JournalOperation } from './operation'
import type { Review } from './proposal'
import { findDuplicateChatEdge } from './structured'
import { completedImport, type Manifest } from './transition'

const storedReceipt = lazyZodSchema(() =>
  z
    .strictObject({
      fingerprint: z.string().nullable(),
      revisionId: z.string().regex(/^[a-f0-9]{64}$/)
    })
    .nullable()
)

function replayResult(
  history: ReturnType<typeof replay>,
  origins: Record<string, string[]>,
  reviewHead: string,
  requestId: string,
  revisionId: string
): AuthorResult {
  return {
    origins,
    reviewHead,
    revisions: Array.from(history.records.values(), ({ revision }) => revision).toReversed(),
    replayed: true,
    receipt: { requestId, revisionId }
  }
}

export function resolveDurableReceipt(
  journal: (operation: JournalOperation) => unknown,
  history: ReturnType<typeof replay>,
  origins: Record<string, string[]>,
  reviewHead: () => string,
  destination: string,
  edit: WorldEdit,
  approvalInput: Review | undefined,
  authorize: () => void,
  retain: () => void
): AuthorResult | undefined {
  const durable = storedReceipt.parse(journal({ kind: 'receipt', request: edit.requestId }))
  if (!durable) {
    return undefined
  }
  const intent = approvalInput?.trace
    ? key('world.reviewed.intent', destination, edit, approvalInput.trace)
    : key('world.intent', destination, edit)
  requireThat(!approvalInput && durable.fingerprint === intent, 'conflict')
  authorize()
  retain()
  return replayResult(history, origins, reviewHead(), edit.requestId, durable.revisionId)
}

export function recordDuplicateChatEdge(
  journal: (operation: JournalOperation) => unknown,
  history: ReturnType<typeof replay>,
  origins: Record<string, string[]>,
  reviewHead: () => string,
  extend: (next: Manifest) => void,
  destination: string,
  head: Manifest,
  edit: Extract<WorldEdit, { op: 'save' }>,
  authorize: () => void,
  retain: () => void
): AuthorResult | undefined {
  const duplicateId = findDuplicateChatEdge(history.records, edit)
  if (!duplicateId) {
    return undefined
  }
  const fingerprint = key('world.intent', destination, edit)
  const next = completedImport.parse(
    journal({
      kind: 'deduplicate',
      generation: head.generation,
      stamp: head.stamp,
      request: edit.requestId,
      fingerprint,
      revisionId: duplicateId
    })
  )
  requireThat(
    next.generation === head.generation + 1 && next.seq === head.seq && next.digest === head.digest,
    'conflict'
  )
  extend(next)
  authorize()
  retain()
  return replayResult(history, origins, reviewHead(), edit.requestId, duplicateId)
}
