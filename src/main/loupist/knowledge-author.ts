import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { key, requireThat } from './contract'
import { graphScope } from './graph/desktop'
import { identity } from './knowledge-boundary'
import type { DispatchKnowledge, KnowledgeSession, Permission } from './knowledge-operations'
import type { AuthorCommand } from './world/operation'

export function bindAuthor(
  profileId: string,
  resolve: () => KnowledgeSession | undefined,
  lifetime: AbortSignal,
  dispatch: DispatchKnowledge,
  workerSignal: () => AbortSignal | undefined
) {
  return async function author(input: AuthorCommand) {
    const value = structuredClone(input)
    const scope = graphScope.parse(value.scope)
    const initial = resolve()
    requireThat(initial && !lifetime.aborted, 'denied')
    const actor = identity.parse(initial.identity)
    const project = actor.ownerKind === 'project'
    const { principal } = actor
    requireThat(
      actor.actor === 'user' &&
        (scope.kind === 'project') === project &&
        scope.owner ===
          (project ? JSON.stringify(['project', principal.projectId]) : principal.projectId) &&
        scope.workspace === principal.workspaceId &&
        scope.sessionId === actor.sessionId &&
        actor.storeWorkspaceId === key('knowledge.workspace', scope.workspace, scope.instance) &&
        (value.purpose === 'editor' ||
          (value.purpose === 'graph' && value.edit === undefined) ||
          (value.purpose === 'processing' && value.edit === undefined)),
      'denied'
    )
    const revoke = new AbortController()
    const active = AbortSignal.any([lifetime, initial.signal, revoke.signal])
    const revoked = new Int32Array(new SharedArrayBuffer(4))
    const stop = () => Atomics.store(revoked, 0, 1)
    const retire = () => revoke.abort()
    let worker: AbortSignal | undefined
    function live() {
      const current = resolve()
      requireThat(
        !active.aborted &&
          current &&
          current.profileId === profileId &&
          current.signal === initial?.signal &&
          same(current.identity, actor) &&
          current.permissions.canRead(structuredClone(actor)) === true &&
          ((value.edit === undefined &&
            !(value.purpose === 'editor' && (value.initialize || value.transition)) &&
            !(
              value.purpose === 'editor' &&
              (value.structured?.review !== undefined || value.structured?.immediate)
            ) &&
            (value.purpose !== 'processing' || value.command.op === 'read')) ||
            current.permissions.canWrite(structuredClone(actor)) === true) &&
          current.author?.(structuredClone(value)) === true &&
          (!worker || workerSignal() === worker) &&
          !active.aborted,
        'denied'
      )
    }
    function check(permission: Permission) {
      if (permission.kind === 'author') {
        const signal = workerSignal()
        requireThat(signal && !signal.aborted && (!worker || worker === signal), 'denied')
        if (!worker) {
          worker = signal
          worker.addEventListener('abort', retire, { once: true })
        }
      } else if (permission.kind !== 'read') {
        return false
      }
      live()
      return true
    }
    active.addEventListener('abort', stop, { once: true })
    try {
      live()
      const result = await dispatch(
        randomUUID(),
        {
          kind: 'begin',
          identity: actor,
          revoked,
          operation: { kind: 'author', value }
        },
        active,
        check
      )
      requireThat(worker && !worker.aborted && result.kind === 'author', 'denied')
      live()
      return result.value
    } finally {
      stop()
      active.removeEventListener('abort', stop)
      worker?.removeEventListener('abort', retire)
    }
  }
}
