import { isMainThread } from 'node:worker_threads'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { key, requireThat } from '../contract'
import type { Identity } from '../knowledge-boundary'
import { isProcessingRead, processingOwner, processingSubject, reviewBatchSize } from './contract'
import { profileConnection } from '../storage/database'
import type { receipt } from './store'
import {
  readSettings,
  writeSettings,
  writeReceipt,
  readReceipt,
  readReceipts,
  preventReplay,
  preference,
  status
} from './store'

const hash = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))
const command = lazyZodSchema(() =>
  z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('read'), runId: z.uuidv4().optional() }),
    z.strictObject({
      op: z.literal('readMany'),
      runIds: z.array(z.uuidv4()).min(1).max(reviewBatchSize),
      revision: hash
    }),
    z.strictObject({
      op: z.literal('configure'),
      revision: hash,
      mode: z.enum(['unset', 'chat', 'model']),
      preference: preference.nullable()
    }),
    z.strictObject({
      op: z.literal('reserve'),
      revision: hash,
      requestId: z.uuidv4(),
      runId: z.uuidv4(),
      digest: hash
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
export type ProcessingCommand = z.infer<typeof command>
export type ProcessingSnapshot = {
  generation: number
  backgroundGrant: boolean
  mode: 'unset' | 'chat' | 'model'
  preference: z.infer<typeof preference> | null
  revision: string
  configuration: string
  last?: z.infer<typeof receipt>
  selected?: z.infer<typeof receipt>
  reviews?: (z.infer<typeof receipt> | undefined)[]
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
  requireThat(!isMainThread, 'denied')
  const action = command.parse(input)
  const owner = processingOwner(profile, actor)
  const caller = key('processing.caller', actor)
  const subject = processingSubject(actor)
  const configuration = key('processing.configuration', config)
  const connection = await profileConnection(directory)
  return connection.processingTransaction(!isProcessingRead(action), (db) => {
    verify()
    const state = readSettings(db, owner)
    const revision = () =>
      key(
        'processing.preference',
        owner,
        state.generation,
        state.preference ?? state.mode,
        configuration
      )
    const run = action.op === 'read' || action.op === 'finish' ? action.runId : undefined
    const selected = readReceipt(db, owner, run)
    if (!isProcessingRead(action)) {
      requireThat(revision() === action.revision, 'stale')
      if (action.op === 'configure') {
        requireThat(
          (action.mode === 'model') === !!action.preference &&
            (!action.preference || action.preference.configuration === configuration),
          'stale'
        )
        state.generation++
        state.mode = action.mode
        state.preference = action.preference
        state.backgroundGrant = !!action.preference
        writeSettings(db, state)
      } else {
        requireThat(state.preference?.configuration === configuration, 'stale')
        if (action.op === 'reserve') {
          const { requestId, runId, digest } = action
          preventReplay(db, owner, requestId, runId)
          writeReceipt(db, owner, {
            requestId,
            runId,
            digest,
            caller,
            subject,
            revision: action.revision,
            status: 'unknown'
          })
          state.latest = runId
          writeSettings(db, state)
        } else {
          requireThat(
            selected &&
              selected.revision === action.revision &&
              selected.caller === caller &&
              selected.status === 'unknown' &&
              !selected.closed,
            'stale'
          )
          requireThat((action.status === 'completed') === !!action.proposal, 'invalid')
          selected.status = action.status
          selected.closed = true
          if (action.proposal) {
            selected.proposal = action.proposal
          }
          writeReceipt(db, owner, selected, true)
        }
      }
      verify()
      live()
    }
    const current = revision()
    const visible = (row: ProcessingSnapshot['selected']) =>
      row?.revision === current &&
      (row.caller === caller || (row.status === 'completed' && row.subject === subject))
        ? row
        : undefined
    let reviews: ProcessingSnapshot['reviews']
    let last: ProcessingSnapshot['last']
    if (action.op === 'readMany') {
      requireThat(action.revision === current, 'stale')
      const ids = action.runIds
      const rows = readReceipts(db, owner, state.latest ? [...ids, state.latest] : ids)
      last = state.latest ? rows.get(state.latest) : undefined
      reviews = ids.map((id) => visible(rows.get(id)))
      verify()
      live()
    } else {
      last = readReceipt(db, owner, state.latest)
    }
    requireThat(!state.latest || last, 'unsupported')
    return {
      generation: state.generation,
      mode: state.mode,
      preference: state.preference,
      backgroundGrant: state.backgroundGrant,
      revision: current,
      configuration,
      last: last?.caller === caller && last.revision === current ? last : undefined,
      selected: visible(selected),
      ...(reviews && { reviews })
    }
  })
}
