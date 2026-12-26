import { isDeepStrictEqual as same } from 'node:util'
import { key, requireThat } from './contract'
import { isProcessingRead } from './processing/contract'
import { graphScope } from './graph/desktop'
import { identity } from './knowledge-boundary'
import type { DispatchKnowledge, KnowledgeSession } from './knowledge-operations'
import type { AuthorCommand } from './world/operation'

export function bindAuthor(
  profileId: string,
  resolve: () => KnowledgeSession | undefined,
  lifetime: AbortSignal,
  dispatch: DispatchKnowledge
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
    const active = AbortSignal.any([lifetime, initial.signal])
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
            !(
              value.purpose === 'editor' &&
              (value.initialize || value.transition || value.article)
            ) &&
            !(
              value.purpose === 'editor' &&
              (value.structured?.review !== undefined || value.structured?.immediate)
            ) &&
            (value.purpose !== 'processing' || isProcessingRead(value.command))) ||
            current.permissions.canWrite(structuredClone(actor)) === true) &&
          current.author?.(structuredClone(value)) === true &&
          !active.aborted,
        'denied'
      )
    }
    const result = await dispatch(
      { kind: 'begin', identity: actor, operation: { kind: 'author', value } },
      active,
      () => {
        live()
        return true
      }
    )
    live()
    return result.value
  }
}
