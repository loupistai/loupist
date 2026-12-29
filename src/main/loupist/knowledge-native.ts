import { atStorageStage } from './storage/stage'
import { sqlitePath } from '../../shared/filesystem/sqlite-path'
import { pinKnowledgeFile } from './knowledge-files'
import { randomUUID } from 'node:crypto'
import { binaryEnvelope, decodeKnowledgeReply, loadKnowledgeAddon } from './knowledge-addon'
import { extname, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import type { LensProof } from './lens-wiki/access'
import type { AuthorNativeCommand } from './world/operation'

import { KnowledgeFailure, type Identity } from './knowledge-boundary'
type Options = {
  addonPath: string
  addonSha256: string
  storePath: string
  create?: true
  current(): Identity | undefined
}

function unavailable(): never {
  throw new KnowledgeFailure('unavailable')
}

// Keep failed cleanup reachable even if the open reply was lost and no owner escaped.
const pendingDisposals = new Set<() => void>()

export function drainKnowledgeDisposals() {
  for (const retry of pendingDisposals) {
    retry()
  }
}

// The owner supplies a protected canonical path, a trusted digest and a secured store path.
export async function openKnowledgeNative(options: Options) {
  const { addonPath, addonSha256, storePath } = options
  if (
    isMainThread ||
    !isAbsolute(addonPath) ||
    extname(addonPath) !== '.node' ||
    !isAbsolute(storePath)
  ) {
    return unavailable()
  }
  const { dispatch, binary } = await loadKnowledgeAddon(addonPath, addonSha256)
  drainKnowledgeDisposals()
  const lease = pinKnowledgeFile(storePath)
  const session = randomUUID()
  let state: 'active' | 'disposing' | 'closed' = 'active'

  function exchange(command: object, revoked?: Int32Array, framed = false): unknown {
    try {
      if (state === 'active') {
        lease.check()
      }
      const bytes = JSON.stringify({ session, command })
      if (revoked && (framed || Buffer.byteLength(bytes) > 131072)) {
        return decodeKnowledgeReply(binary(binaryEnvelope(Buffer.from(bytes)), revoked))
      }
      return decodeKnowledgeReply(revoked ? dispatch(bytes, revoked) : dispatch(bytes))
    } catch (error) {
      if (error instanceof KnowledgeFailure) {
        throw error
      }
      return unavailable()
    } finally {
      if (state === 'active') {
        lease.check()
      }
    }
  }

  function send(command: object) {
    if (state !== 'active') {
      return unavailable()
    }
    return exchange(command)
  }

  function checkActor(actor: Identity, revoked: Int32Array) {
    if (
      state !== 'active' ||
      actor.actor !== 'user' ||
      !isDeepStrictEqual(options.current(), actor) ||
      Atomics.load(revoked, 0) !== 0
    ) {
      return unavailable()
    }
  }

  function close() {
    if (state === 'closed') {
      return
    }
    state = 'disposing'
    pendingDisposals.add(close)
    if (exchange({ op: 'close' }) !== null) {
      return unavailable()
    }
    lease.close()
    pendingDisposals.delete(close)
    state = 'closed'
  }

  function discardSession() {
    try {
      close()
    } catch {
      // Explicit close or the next open retries only this generation.
    }
  }

  try {
    if (send({ op: options.create ? 'open' : 'existing', path: sqlitePath(storePath) }) !== 1) {
      return unavailable()
    }
  } catch (error) {
    // A failed reply may follow a successful open. Close only this generation.
    discardSession()
    atStorageStage(
      error instanceof KnowledgeFailure ? error : new KnowledgeFailure('unavailable'),
      'sqlite_open'
    )
  }
  return {
    get active() {
      return state === 'active'
    },
    author(command: AuthorNativeCommand, revoked: Int32Array) {
      checkActor(command.identity, revoked)
      return command.op === 'author' && command.version === 1
        ? exchange(command, revoked, command.action === 'journal')
        : unavailable()
    },
    provision(identity: Identity, revoked: Int32Array) {
      checkActor(identity, revoked)
      if (exchange({ op: 'provision', identity, request: randomUUID() }, revoked) !== null) {
        return unavailable()
      }
    },
    explain(identity: Identity, revoked: Int32Array) {
      checkActor(identity, revoked)
      const reason = exchange({ op: 'explain', identity }, revoked)
      if (reason === 'setup-required' || reason === 'disabled') {
        throw new KnowledgeFailure(reason)
      }
    },
    verifyLens(proof: LensProof, revoked: Int32Array) {
      return (
        state === 'active' &&
        !Atomics.load(revoked, 0) &&
        exchange({ op: 'lens', proof }, revoked) === true
      )
    },
    close
  }
}
