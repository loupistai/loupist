import { isMainThread } from 'node:worker_threads'
import { id as nativeId } from '../../shared/rpc-contract/loupist-execution-params'
import { requireThat } from './contract'
import { identity, KnowledgeFailure } from './knowledge-boundary'
import { openKnowledgeNative } from './knowledge-native'
import { explainDeniedScope, prepareScope, checkedStorePath } from './knowledge-scope-worker'
import { runAuthor } from './world/operation'
import type {
  KnowledgeRequest,
  KnowledgeResult,
  Begin,
  Permission,
  PolicyRequest,
  Provision
} from './knowledge-operations'

export function createKnowledgeWorker(
  directory: string,
  provision: Provision,
  storePath: () => Promise<string>,
  send: (request: PolicyRequest) => void
) {
  requireThat(!isMainThread && provision.profileId, 'unavailable')
  const { profileId, addonPath, addonSha256 } = provision
  let closed = false
  let owner: Awaited<ReturnType<typeof openKnowledgeNative>> | undefined
  let active: { id: number; begin: Begin } | undefined

  function current() {
    if (closed || !active || Atomics.load(active.begin.revoked, 0) !== 0) {
      throw new KnowledgeFailure('denied')
    }
    return active.begin.identity
  }

  // Only the storage worker waits, outside SQL transactions. No callbacks cross the port.
  function allowed(permission: Permission) {
    current()
    if (!active) {
      return false
    }
    const verdict = new Int32Array(new SharedArrayBuffer(4))
    send({ id: active.id, permission, verdict })
    if (Atomics.wait(verdict, 0, 0, 2000) === 'timed-out') {
      throw new KnowledgeFailure('unavailable')
    }
    current()
    return Atomics.load(verdict, 0) === 1
  }

  async function prepare(begin: Begin) {
    requireThat(allowed({ kind: 'read' }), 'denied')
    await prepareScope(
      directory,
      provision,
      begin,
      allowed,
      () => !closed && active?.begin === begin && Atomics.load(begin.revoked, 0) === 0,
      () => {
        owner?.close()
        owner = undefined
      }
    )
    current()
    if (owner && !owner.active) {
      owner.close()
      owner = undefined
    }
    if (!owner) {
      const path = await checkedStorePath(storePath, provision)
      current()
      const candidate = await openKnowledgeNative({
        addonPath,
        addonSha256,
        storePath: path,
        current
      })
      try {
        requireThat(allowed({ kind: 'read' }), 'denied')
        owner = candidate
      } catch (error) {
        candidate.close()
        throw error
      }
    }
    return owner
  }

  async function start(begin: Begin): Promise<KnowledgeResult> {
    const { operation } = begin
    const actor = identity.parse(current())
    const { hostId, projectId, viewerId, callerKey } = actor.principal
    requireThat(
      [hostId, projectId, viewerId, callerKey].every((value) => nativeId.safeParse(value).success),
      'denied'
    )
    requireThat(actor.actor === 'user' && operation.kind === 'author', 'denied')
    const opened = await prepare(begin)
    try {
      const value = await runAuthor({
        directory,
        profileId,
        identity: actor,
        value: operation.value,
        revoked: begin.revoked,
        allowed: () => allowed({ kind: 'author' }),
        native: opened
      })
      requireThat(allowed({ kind: 'author' }), 'denied')
      return { kind: 'author', value }
    } catch (error) {
      if (
        error instanceof KnowledgeFailure &&
        error.message === 'denied' &&
        allowed({ kind: 'author' })
      ) {
        explainDeniedScope(directory, actor)
      }
      throw error
    }
  }
  async function run({ id, ticket, knowledge }: KnowledgeRequest): Promise<KnowledgeResult> {
    requireThat(!closed && !active && ticket, 'unavailable')
    try {
      active = { id, begin: knowledge }
      return await start(knowledge)
    } finally {
      active = undefined
    }
  }
  return {
    run,
    close() {
      closed = true
      owner?.close()
    }
  }
}
