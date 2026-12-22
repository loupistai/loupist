import { isMainThread } from 'node:worker_threads'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { key, requireThat } from '../contract'
import type { Identity } from '../knowledge-boundary'
import { processingOwner, processingSubject } from './contract'
import { profileConnection } from '../storage/database'
import type { receipt } from './store'
import {
  readSettings,
  writeSettings,
  writeReceipt,
  readReceipt,
  preventReplay,
  preference,
  status
} from './store'

const hash = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))
const command = lazyZodSchema(() =>
  z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('read'), runId: z.uuidv4().optional() }),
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
  return connection.processingTransaction(action.op !== 'read', (db) => {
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
    if (action.op !== 'read') {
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
    const last = readReceipt(db, owner, state.latest)
    requireThat(!state.latest || last, 'unsupported')
    const visible =
      selected?.revision === current &&
      (selected.caller === caller ||
        (selected.status === 'completed' && selected.subject === subject))
    return {
      generation: state.generation,
      mode: state.mode,
      preference: state.preference,
      backgroundGrant: state.backgroundGrant,
      revision: current,
      configuration,
      last: last?.caller === caller && last.revision === current ? last : undefined,
      selected: visible ? selected : undefined
    }
  })
}
