import { sqlitePath } from '../../shared/filesystem/sqlite-path'
import { pinKnowledgeFile } from './knowledge-files'
import { randomUUID } from 'node:crypto'
import { binaryEnvelope, loadKnowledgeAddon } from './knowledge-addon'
import { extname, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import type { AuthorNativeCommand } from './world/operation'

import { KnowledgeFailure, type Identity } from './knowledge-boundary'
type Options = {
  addonPath: string
  addonSha256: string
  storePath: string
  current(): Identity | undefined
}

function unavailable(): never {
  throw new KnowledgeFailure('unavailable')
}

function decode(result: unknown): unknown {
  if (typeof result !== 'string') {
    return unavailable()
  }
  const reply: unknown = JSON.parse(result)
  if (!reply || typeof reply !== 'object' || Object.keys(reply).length !== 1) {
    return unavailable()
  }
  if ('Ok' in reply) {
    return reply.Ok
  }
  if ('Err' in reply) {
    switch (reply.Err) {
      case 'upgrade_required':
      case 'newer_data':
      case 'recovery_required':
      case 'upgrade_in_progress':
      case 'invalid':
      case 'unsupported':
      case 'missing':
      case 'entity_not_found':
      case 'community_not_found':
      case 'denied':
      case 'stale':
      case 'conflict':
      case 'unconfirmed':
        throw new KnowledgeFailure(reply.Err)
    }
  }
  return unavailable()
}

// Keep failed cleanup reachable even if the open reply was lost and no owner escaped.
const pendingDisposals = new Set<() => void>()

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
  for (const retry of pendingDisposals) {
    retry()
  }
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
        return decode(binary(binaryEnvelope(Buffer.from(bytes)), revoked))
      }
      return decode(revoked ? dispatch(bytes, revoked) : dispatch(bytes))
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

  function guarded(command: AuthorNativeCommand, revoked: Int32Array) {
    const actor = command.identity
    if (
      state !== 'active' ||
      command.version !== 1 ||
      actor.actor !== 'user' ||
      !isDeepStrictEqual(options.current(), actor) ||
      Atomics.load(revoked, 0) !== 0
    ) {
      return unavailable()
    }
    return exchange(command, revoked, command.action === 'journal')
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
    pendingDisposals.delete(close)
    lease.close()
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
    if (send({ op: 'open', path: sqlitePath(storePath) }) !== 1) {
      return unavailable()
    }
  } catch (error) {
    // A failed reply may follow a successful open. Close only this generation.
    discardSession()
    if (error instanceof KnowledgeFailure) {
      throw error
    }
    return unavailable()
  }
  return {
    get active() {
      return state === 'active'
    },
    author(command: AuthorNativeCommand, revoked: Int32Array) {
      return command.op === 'author' ? guarded(command, revoked) : unavailable()
    },
    close
  }
}
