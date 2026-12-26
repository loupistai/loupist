import { isDeepStrictEqual as same } from 'node:util'
import { key, requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import type { KnowledgeSession } from '../knowledge-operations'
import { worldGrantSignal } from '../world/lifetime'
import type { AuthorCommand } from '../world/operation'
import { isProcessingRead, processingOwner, processingSubject, reviewBatchSize } from './contract'
import type { WorldProcessingState } from '../../../shared/world-processing'
import { processingState } from './selection'
import type { Resolve } from './run'
import type { ProcessingCommand } from './settings'

export function binding(context: WorldContext, configuration: AbortSignal) {
  const { profileId, identity, scope, client } = context
  const signal = worldGrantSignal(context.signal, configuration)
  const owner = processingOwner(profileId, identity)
  const caller =
    identity.principal.callerKey ===
    key('desktop.reader', identity.sessionId, 'world', identity.epoch)
      ? processingSubject(identity)
      : key('processing.caller', identity)
  function check() {
    context.check()
    signal.throwIfAborted()
    requireThat(
      identity.actor === 'user' && scope.view === 'world' && scope.host === 'local',
      'denied'
    )
  }
  async function access(command: ProcessingCommand = { op: 'read' }) {
    check()
    const value: AuthorCommand = { purpose: 'processing', scope, command }
    const current = () => {
      check()
      return true
    }
    const session: KnowledgeSession = {
      identity,
      profileId,
      signal,
      author(input) {
        return current() && same(value, input)
      },
      permissions: {
        canRead: (actor) => current() && same(actor, identity),
        canWrite: (actor) => !isProcessingRead(command) && current() && same(actor, identity)
      }
    }
    const result = await client
      .bind(() => {
        check()
        return session
      }, signal)
      .author(value)
    check()
    requireThat(result.processing, 'unavailable')
    return result.processing
  }
  check()
  return { profileId, owner, worldOwner: scope.owner, caller, check, signal, access }
}

export async function readReviewStates(
  context: WorldContext,
  bound: ReturnType<typeof binding>,
  resolve: Resolve,
  runs: string[]
) {
  const initial = await bound.access()
  const capability = await resolve(context, initial, 'selected')
  const states = new Map<string, WorldProcessingState>()
  for (let offset = 0; offset < runs.length; offset += reviewBatchSize) {
    capability.check?.()
    const runIds = runs.slice(offset, offset + reviewBatchSize)
    const snapshot = await bound.access({ op: 'readMany', runIds, revision: initial.revision })
    requireThat(snapshot.backgroundGrant === initial.backgroundGrant, 'stale')
    const { reviews } = snapshot
    requireThat(reviews?.length === runIds.length, 'unavailable')
    for (const [i, runId] of runIds.entries()) {
      bound.check()
      states.set(runId, processingState({ ...snapshot, selected: reviews[i] }, capability, true))
    }
  }
  bound.check()
  capability.check?.()
  return states
}
