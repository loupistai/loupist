import { atStorageStage } from './storage/stage'
import { requireProfilePath } from './profile-path'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureProfileFolder } from './profile-folders'
import { isMainThread } from 'node:worker_threads'
import { id as nativeId } from '../../shared/rpc-contract/loupist-execution-params'
import { requireThat } from './contract'
import { identity, KnowledgeFailure } from './knowledge-boundary'
import type { LensProof } from './lens-wiki/access'
import { drainKnowledgeDisposals, openKnowledgeNative } from './knowledge-native'
import { prepareScope, checkedStorePath } from './knowledge-scope-worker'
import { runAuthor } from './world/operation'
import type { KnowledgeResult, Begin, Provision } from './knowledge-operations'

async function knowledgePath(directory: string) {
  const path = join(directory, 'loupist', 'knowledge-v1.sqlite')
  const file = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new KnowledgeFailure('setup-required')
    }
    atStorageStage(error, 'file_identity')
  })
  if (!file.isFile() || file.nlink !== 1 || file.size <= 0) {
    atStorageStage(new KnowledgeFailure('unavailable'), 'file_identity')
  }
  await requireProfilePath(path, 'knowledge-worker')
  return path
}

export function createKnowledgeWorker(directory: string, provision: Provision) {
  requireThat(!isMainThread && provision.profileId, 'unavailable')
  const { profileId, addonPath, addonSha256 } = provision
  let closed = false
  let owner: Awaited<ReturnType<typeof openKnowledgeNative>> | undefined
  let active: Begin | undefined

  function current() {
    if (closed || !active || Atomics.load(active.revoked, 0) !== 0) {
      throw new KnowledgeFailure('denied')
    }
    return active.identity
  }

  function release() {
    owner?.close()
    owner = undefined
    drainKnowledgeDisposals()
  }

  async function prepare(begin: Begin) {
    current()
    if (!owner) {
      await ensureProfileFolder(directory).catch((error: unknown) =>
        atStorageStage(error, 'file_creation')
      )
    }
    const setup = await prepareScope(
      directory,
      provision,
      begin,
      () => !closed && active === begin && Atomics.load(begin.revoked, 0) === 0,
      release
    )
    const opened = await open(current)
    if (setup) {
      setup()
      opened.provision(current(), begin.revoked)
    }
    return opened
  }

  async function open(check: () => void) {
    check()
    if (owner && !owner.active) {
      owner.close()
      owner = undefined
    }
    if (!owner) {
      const path = await checkedStorePath(() => knowledgePath(directory), provision)
      check()
      const candidate = await openKnowledgeNative({
        addonPath,
        addonSha256,
        storePath: path,
        current
      })
      try {
        check()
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
        native: opened
      })
      current()
      const input = operation.value
      if (
        input.purpose === 'editor' &&
        input.edit &&
        input.chat &&
        !input.desktop &&
        value.receipt
      ) {
        return {
          kind: 'author',
          value: { revisions: [], receipt: value.receipt, replayed: value.replayed }
        }
      }
      return { kind: 'author', value }
    } catch (error) {
      if (
        error instanceof KnowledgeFailure &&
        error.message === 'denied' &&
        Atomics.load(begin.revoked, 0) === 0
      ) {
        opened.explain(actor, begin.revoked)
      }
      atStorageStage(error, 'sqlite_query')
    }
  }
  async function run(knowledge: Begin): Promise<KnowledgeResult> {
    requireThat(!closed && !active, 'unavailable')
    try {
      active = knowledge
      return await start(knowledge)
    } finally {
      active = undefined
    }
  }
  return {
    run,
    async verifyLens(proof: LensProof, revoked: Int32Array) {
      const check = () => requireThat(!closed && !active && !Atomics.load(revoked, 0), 'denied')
      try {
        return (await open(check)).verifyLens(proof, revoked)
      } catch {
        // An unavailable or revoked source must leave ordinary Lens pages usable.
        return false
      }
    },
    close() {
      closed = true
      release()
    }
  }
}
