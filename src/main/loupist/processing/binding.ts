import { isDeepStrictEqual as same } from 'node:util'
import { key, requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import type { KnowledgeSession } from '../knowledge-operations'
import type { AuthorCommand } from '../world/operation'
import { processingOwner, processingSubject } from './contract'
import type { ProcessingCommand } from './settings'

export function binding(context: WorldContext, configuration: AbortSignal) {
  const { profileId, identity, scope, client } = context
  const signal = AbortSignal.any([context.signal, configuration])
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
        canWrite: (actor) => command.op !== 'read' && current() && same(actor, identity)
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
