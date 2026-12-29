import { atStorageStage } from './storage/stage'
import { isDeepStrictEqual } from 'node:util'
import formats from '../../shared/loupist/upgrade/formats.json' with { type: 'json' }
import manifest from '../../../crates/loupist-knowledge/schema-manifest.json' with { type: 'json' }
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { KnowledgeFailure, nativeFailureCode } from './knowledge-boundary'

function unavailable(): never {
  throw new KnowledgeFailure('unavailable')
}

export function decodeKnowledgeReply(result: unknown): unknown {
  if (typeof result !== 'string') {
    return unavailable()
  }
  let reply: unknown
  try {
    reply = JSON.parse(result)
  } catch {
    return unavailable()
  }
  if (!reply || typeof reply !== 'object' || Object.keys(reply).length !== 1) {
    return unavailable()
  }
  if ('Ok' in reply && Object.hasOwn(reply, 'Ok')) {
    return reply.Ok
  }
  if ('Err' in reply && Object.hasOwn(reply, 'Err')) {
    const code = nativeFailureCode.safeParse(reply.Err)
    if (code.success) {
      throw new KnowledgeFailure(code.data)
    }
  }
  return unavailable()
}

export function binaryEnvelope(payload: Buffer) {
  if (!payload.length || payload.length > 128 * 1024 * 1024) {
    return unavailable()
  }
  const header = Buffer.alloc(40)
  header.write('LOU1')
  header.writeUInt32BE(payload.length, 4)
  createHash('sha256').update(payload).digest().copy(header, 8)
  const frames: Buffer[] = [header]
  for (let offset = 0; offset < payload.length; offset += 65536) {
    const sequence = Buffer.alloc(4)
    sequence.writeUInt32BE(offset / 65536)
    frames.push(sequence, payload.subarray(offset, offset + 65536))
  }
  return Buffer.concat(frames)
}

let loaded: { path: string; sha256: string; addon: unknown } | undefined
export async function loadKnowledgeAddon(addonPath: string, addonSha256: string) {
  try {
    return await verifiedAddon(addonPath, addonSha256)
  } catch {
    atStorageStage(new KnowledgeFailure('missing-binary'), 'knowledge_addon')
  }
}

async function verifiedAddon(addonPath: string, addonSha256: string) {
  const pin =
    process.platform === 'win32' ? (await import('./knowledge-files')).pinKnowledgeFile : undefined
  let moduleLease
  let addon: unknown
  try {
    moduleLease = pin?.(addonPath, true)
    const file = await lstat(addonPath, { bigint: true })
    if (!file.isFile() || file.nlink !== 1n || (await realpath(addonPath)) !== addonPath) {
      return unavailable()
    }
    const digest = createHash('sha256')
      .update(await readFile(addonPath))
      .digest('hex')
    // Recheck identity after I/O, then keep cache validation and session open in the same turn.
    const current = await lstat(addonPath, { bigint: true })
    const load = createRequire(addonPath)
    if (
      digest !== addonSha256 ||
      !current.isFile() ||
      current.nlink !== 1n ||
      current.dev !== file.dev ||
      current.ino !== file.ino ||
      current.ctimeNs !== file.ctimeNs ||
      load.resolve(addonPath) !== addonPath
    ) {
      return unavailable()
    }
    // A cached module can outlive the file that supplied it. Upgrades require a fresh worker.
    const cached = load.cache[addonPath]
    if (loaded) {
      if (
        loaded.path !== addonPath ||
        loaded.sha256 !== addonSha256 ||
        cached?.exports !== loaded.addon
      ) {
        return unavailable()
      }
      addon = loaded.addon
    } else {
      if (cached) {
        return unavailable()
      }
      addon = load(addonPath)
      loaded = { path: addonPath, sha256: addonSha256, addon }
    }
  } catch {
    return unavailable()
  } finally {
    moduleLease?.close()
  }
  if (!addon || typeof addon !== 'object' || !('knowledgeV1' in addon)) {
    return unavailable()
  }
  const dispatch = typeof addon.knowledgeV1 === 'function' ? addon.knowledgeV1 : unavailable()
  const binary =
    'knowledgeBinaryV1' in addon && typeof addon.knowledgeBinaryV1 === 'function'
      ? addon.knowledgeBinaryV1
      : unavailable()

  const capabilities = decodeKnowledgeReply(
    dispatch(JSON.stringify({ session: '', command: { op: 'capabilities' } }))
  )
  if (
    !isDeepStrictEqual(capabilities, {
      protocol: formats.protocol,
      knowledge: formats.knowledge,
      layouts: manifest
    })
  ) {
    return unavailable()
  }
  return { dispatch, binary }
}
