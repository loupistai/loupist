import { requireThat } from './contract'
import { KnowledgeFailure } from './knowledge-boundary'
import { loadKnowledgeAddon } from './knowledge-addon'
import type { Begin, Provision } from './knowledge-operations'
import { prepareKnowledgeFile } from './knowledge-provision'

export async function checkedStorePath(storePath: () => Promise<string>, provision: Provision) {
  try {
    return await storePath()
  } catch (error) {
    if (error instanceof KnowledgeFailure && error.message === 'setup-required') {
      await loadKnowledgeAddon(provision.addonPath, provision.addonSha256)
    }
    throw error
  }
}

export async function prepareScope(
  directory: string,
  provision: Provision,
  begin: Begin,
  live: () => boolean,
  close: () => void
) {
  const { operation, identity: actor } = begin
  if (
    operation.kind === 'author' &&
    operation.value.purpose === 'editor' &&
    operation.value.initialize
  ) {
    const { scope, edit, structured, review } = operation.value
    requireThat(
      !edit &&
        !operation.value.article &&
        !structured &&
        !review &&
        actor.actor === 'user' &&
        actor.ownerKind === 'project' &&
        scope.view === 'world' &&
        scope.kind === 'project' &&
        scope.owner === JSON.stringify(['project', actor.principal.projectId]) &&
        scope.sessionId === actor.sessionId &&
        scope.workspace === actor.principal.workspaceId &&
        scope.viewer === JSON.stringify([provision.profileId, null, null, null]),
      'denied'
    )
  } else {
    return
  }
  requireThat(provision.desktopSetup === true && live(), 'denied')
  close()
  return prepareKnowledgeFile(directory, provision, live)
}
