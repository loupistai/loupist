import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { id, time } from '../../shared/rpc-contract/loupist-execution-params'
export const setupDraft = lazyZodSchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id,
    vaultId: id,
    base: time,
    worldRef: id,
    lensRef: id
  })
)

const digest = lazyZodSchema(() => z.string().regex(/^[0-9a-f]{64}$/))
const text = lazyZodSchema(() => z.string().min(1))
export const identity = lazyZodSchema(() =>
  z.strictObject({
    principal: z.strictObject({
      hostId: text,
      projectId: text,
      workspaceId: text,
      viewerId: text,
      callerKey: text
    }),
    ownerKind: z.enum(['project', 'standaloneBot']),
    storeWorkspaceId: id,
    sessionId: id,
    epoch: text,
    actor: z.enum(['agent', 'user'])
  })
)
export type Identity = z.infer<typeof identity>

const fields = lazyZodSchema(() =>
  z.strictObject({
    version: z.literal(1),
    fields: z
      .array(z.strictObject({ id, label: text, kind: z.enum(['text', 'integer', 'boolean']) }))
      .min(1)
      .max(64),
    view: z.strictObject({ kind: z.literal('field'), fieldId: id }).nullable(),
    operations: z.array(z.never())
  })
)
const citation = lazyZodSchema(() =>
  z.strictObject({
    object: z.strictObject({ sourceId: id, objectId: id, revision: id, representation: id }),
    routeId: id,
    digest,
    selection: z.strictObject({ start: time, end: time.positive() }),
    selectedDigest: digest
  })
)
const document = lazyZodSchema(() =>
  z.union([
    z.strictObject({ settings: z.literal('off'), pins: z.array(z.never()) }),
    z.strictObject({ settings: z.strictObject({ fields }), pins: z.array(citation).max(16) })
  ])
)
export const resolution = lazyZodSchema(() => z.strictObject({ fingerprint: digest, document }))
export const binding = lazyZodSchema(() =>
  z.strictObject({
    version: z.literal(1),
    creator: identity,
    input: setupDraft,
    draftRevision: z.literal(1),
    fingerprint: digest,
    documentHash: digest
  })
)
export type Binding = z.infer<typeof binding>

export const application = lazyZodSchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id,
    draftId: id,
    base: time,
    previewHash: digest
  })
)
export const receipt = lazyZodSchema(() =>
  z.strictObject({
    requestId: id,
    operation: z.literal('apply'),
    digest,
    draftId: id,
    draftRevision: time.positive(),
    revision: time.positive()
  })
)
export const decision = lazyZodSchema(() =>
  z.strictObject({
    user: identity,
    bindingHash: digest,
    apply: application,
    draftRevision: time.positive(),
    reviewHash: digest,
    state: z.enum(['offered', 'declined', 'pending', 'retired', 'committed']),
    receipt: receipt.optional()
  })
)

export const nativeFailureCode = lazyZodSchema(() =>
  z.enum([
    'upgrade_required',
    'newer_data',
    'upgrade_in_progress',
    'recovery_required',
    'invalid',
    'denied',
    'unsupported',
    'missing',
    'entity_not_found',
    'community_not_found',
    'unconfirmed',
    'stale',
    'conflict',
    'unavailable'
  ])
)

export class KnowledgeFailure extends Error {
  constructor(
    code: z.infer<typeof nativeFailureCode> | 'setup-required' | 'missing-binary' | 'disabled'
  ) {
    super(code)
  }
}
