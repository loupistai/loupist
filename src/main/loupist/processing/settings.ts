import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { key, requireThat } from '../contract'
import type { Identity } from '../knowledge-boundary'
import { processingOwner, processingSubject, route } from './contract'
import { openJournal } from '../world/storage'

const hash = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))
const preference = lazyZodSchema(() =>
  z.strictObject({
    route,
    stamp: hash,
    configuration: hash
  })
)
const choice = lazyZodSchema(() => z.union([preference, z.literal('auto')]).nullable())
const status = lazyZodSchema(() =>
  z.enum(['unknown', 'no_evidence', 'completed', 'failed', 'cancelled'])
)
const receipt = lazyZodSchema(() =>
  z.strictObject({
    requestId: z.uuidv4(),
    runId: z.uuidv4(),
    digest: hash,
    caller: hash,
    subject: hash.optional(),
    revision: hash,
    status,
    closed: z.literal(true).optional(),
    proposal: hash.optional(),
    automatic: preference.optional()
  })
)
const command = lazyZodSchema(() =>
  z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('read'), runId: z.uuidv4().optional() }),
    z.strictObject({
      op: z.literal('configure'),
      revision: hash,
      preference: choice
    }),
    z.strictObject({
      op: z.literal('reserve'),
      revision: hash,
      requestId: z.uuidv4(),
      runId: z.uuidv4(),
      digest: hash,
      automatic: preference.optional()
    }),
    z.strictObject({
      op: z.literal('finish'),
      revision: hash,
      runId: z.uuidv4(),
      status,
      proposal: hash.optional()
    })
  ])
)
const schema = lazyZodSchema(() =>
  z.strictObject({
    version: z.literal([1, 2]),
    owner: hash,
    generation: z.int().positive(),
    preference: choice,
    receipts: z.array(receipt).max(1024)
  })
)
export type ProcessingCommand = z.infer<typeof command>
export type ProcessingSnapshot = {
  generation: number
  automatic: boolean
  preference: z.infer<typeof preference> | null
  revision: string
  configuration: string
  last?: z.infer<typeof receipt>
  selected?: z.infer<typeof receipt>
}

function encode(state: z.infer<typeof schema>) {
  const bytes = Buffer.from(JSON.stringify(schema.parse(state)))
  return Buffer.concat([Buffer.from(key('processing.settings', bytes.toString())), bytes])
}

function decode(before: Buffer, owner: string) {
  const state = schema.parse(JSON.parse(before.subarray(64).toString()))
  const { receipts } = state
  requireThat(
    state.owner === owner &&
      encode(state).equals(before) &&
      (state.version === 1
        ? receipts.every((row) => !row.subject && !row.closed)
        : receipts.length <= 1) &&
      receipts.every((row) => (row.status === 'completed') === !!row.proposal) &&
      new Set(receipts.map((row) => row.requestId)).size === receipts.length &&
      new Set(receipts.map((row) => row.runId)).size === receipts.length,
    'unsupported'
  )
  return state
}

export async function processingTurn(
  directory: string,
  profile: string,
  actor: Identity,
  config: { scopeEpoch: string; configRevision: string },
  input: ProcessingCommand,
  verify: () => void,
  live: () => void
): Promise<ProcessingSnapshot> {
  const action = command.parse(input)
  const owner = processingOwner(profile, actor)
  const caller = key('processing.caller', actor)
  const subject = processingSubject(actor)
  const configuration = key('processing.configuration', config)
  const byRequest = (id: string) => key('processing.request.index', owner, id)
  const byRun = (id: string) => key('processing.run.index', owner, id)
  const run = action.op === 'read' || action.op === 'finish' ? action.runId : undefined
  const lookups =
    action.op === 'reserve'
      ? [byRequest(action.requestId), byRun(action.runId)]
      : run
        ? [byRun(run)]
        : []
  const journal = await openJournal(directory, owner, lookups)
  verify()
  const { before } = journal
  const state: z.infer<typeof schema> = before
    ? decode(before, owner)
    : { version: 2, owner, generation: 1, preference: 'auto', receipts: [] }
  const { receipts } = state
  const revision = () =>
    key('processing.preference', owner, state.generation, state.preference, configuration)
  const bytes = run && journal.archived.get(byRun(run))
  const selected =
    receipts.find((candidate) => candidate.runId === run) ??
    (bytes && bytes.length > 64 ? decode(bytes, owner).receipts[0] : undefined)
  requireThat(!selected || selected.runId === run, 'unsupported')
  if (action.op !== 'read') {
    requireThat(revision() === action.revision, 'stale')
    if (action.op === 'configure') {
      requireThat(
        action.preference === 'auto' ||
          !action.preference ||
          action.preference.configuration === configuration,
        'stale'
      )
      state.generation++
      state.preference = action.preference
    } else {
      const automatic = action.op === 'reserve' ? action.automatic : selected?.automatic
      requireThat(
        state.preference === 'auto'
          ? automatic?.configuration === configuration
          : !automatic && state.preference?.configuration === configuration,
        'stale'
      )
      if (action.op === 'reserve') {
        const { requestId, runId, digest } = action
        requireThat(
          !journal.archived.size &&
            !receipts.some((row) => row.requestId === requestId || row.runId === runId),
          'conflict'
        )
        receipts.push({
          requestId,
          runId,
          digest,
          caller,
          subject,
          revision: action.revision,
          automatic,
          status: 'unknown'
        })
      } else {
        const row = selected
        requireThat(
          row &&
            row.revision === action.revision &&
            row.caller === caller &&
            row.runId === action.runId &&
            row.status === 'unknown' &&
            !row.closed,
          'stale'
        )
        requireThat((action.status === 'completed') === !!action.proposal, 'invalid')
        row.status = action.status
        row.closed = true
        if (action.proposal) {
          row.proposal = action.proposal
        }
      }
    }
    // Retire previous runs atomically with the new head. Keep only idempotency keys for non-proposals.
    state.version = 2
    const archive = new Map<string, Buffer>()
    const older = receipts.splice(0, Math.max(0, receipts.length - 1))
    if (selected && !receipts.includes(selected) && !older.includes(selected)) {
      older.push(selected)
    }
    for (const row of older) {
      archive.set(byRequest(row.requestId), Buffer.from(row.runId))
      archive.set(
        byRun(row.runId),
        row.status === 'completed' || (row.status === 'unknown' && !row.closed)
          ? encode({ ...state, preference: null, receipts: [row] })
          : Buffer.from(row.status)
      )
    }
    await journal.commit(encode(state), verify, live, archive)
    verify()
  }
  const current = revision()
  const last = receipts.findLast((row) => row.caller === caller && row.revision === current)
  const visible =
    selected?.revision === current &&
    (selected.caller === caller ||
      (selected.status === 'completed' && selected.subject === subject))
  return {
    generation: state.generation,
    automatic: state.preference === 'auto',
    preference:
      state.preference === 'auto'
        ? ((visible ? selected?.automatic : null) ?? null)
        : state.preference,
    revision: current,
    configuration,
    last,
    selected: visible ? selected : undefined
  }
}
