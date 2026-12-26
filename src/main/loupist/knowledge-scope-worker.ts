import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import Database from '../sqlite/sync-database'
import { requireThat } from './contract'
import { KnowledgeFailure, type Identity } from './knowledge-boundary'
import { pinKnowledgeFile } from './knowledge-files'
import { loadKnowledgeAddon } from './knowledge-addon'
import type { Begin, Provision } from './knowledge-operations'
import { provisionKnowledgeScope, knowledgeVersion, requireLayout } from './knowledge-provision'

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
  await provisionKnowledgeScope(directory, actor, live, provision, live)
  requireThat(live(), 'denied')
}

const disabledDocument = lazyZodSchema(() =>
  z.strictObject({ settings: z.literal('off'), pins: z.array(z.never()).optional() })
)

function isDisabledDocument(body: string) {
  try {
    const value: unknown = JSON.parse(body)
    return disabledDocument.safeParse(value).success
  } catch {
    // Preserve the original denial when the stored document cannot explain it.
    return false
  }
}

export function explainDeniedScope(directory: string, actor: Identity) {
  const path = join(directory, 'loupist', 'knowledge-v1.sqlite')
  const lease = pinKnowledgeFile(path)
  try {
    const db = new Database(path, { fileMustExist: true, readonly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN')
      requireThat(requireLayout(db) === knowledgeVersion, 'unsupported')
      const { hostId, projectId, viewerId } = actor.principal
      const scope = JSON.stringify({ hostId, owner: { [actor.ownerKind]: projectId } })
      const access = db
        .prepare('SELECT 1 FROM scope_access WHERE scope=? AND viewer=? AND enabled=1 AND epoch>0')
        .get(scope, viewerId)
      if (!access && db.prepare('SELECT 1 FROM scope_access WHERE scope=?').get(scope)) {
        return
      }
      const config = db
        .prepare('SELECT document FROM config WHERE scope=? ORDER BY revision DESC LIMIT 1')
        .get(scope)
      lease.check()
      if (!config) {
        throw new KnowledgeFailure('setup-required')
      }
      if (access && typeof config.document === 'string' && isDisabledDocument(config.document)) {
        throw new KnowledgeFailure('disabled')
      }
    } finally {
      db.close()
    }
  } finally {
    lease.close()
  }
}
