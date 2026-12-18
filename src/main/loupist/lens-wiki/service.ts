import { parseInput } from '../../../shared/loupist/input-issue'
import {
  lensRequest,
  validateLensInput,
  type LensRequest
} from '../../../shared/loupist/lens-request'
import type { Access } from '../workspace-access'
import { isLensLookup } from '../context/knowledge-access-policy'
import { withLensInstruction } from '../context/lens-instruction'
import { key, requireThat } from '../contract'
import { worldDestination } from '../investment-storage'
import { profileStorage } from '../storage/client'
import { configurationLifetime, worldReadLifetime } from '../world/publisher'
import type { LensWork } from './worker'

export type LensHost = {
  profileDir: string
  scopeKey: string
  access: Access
  signal: AbortSignal
  actor: 'user' | 'agent'
  passive?: true
  current: () => boolean
}

function check(host: LensHost) {
  requireThat(
    !host.signal.aborted &&
      host.current() &&
      host.access.current() &&
      host.access.project === host.scopeKey &&
      host.access.directory === host.profileDir,
    'denied'
  )
}

async function dispatch(host: LensHost, request: LensWork['request'], instructed = false) {
  check(host)
  const { access, actor, scopeKey, passive } = host
  const { profile, installation, projectId } = access
  const viewer = key('knowledge.local.viewer', profile.id, profile.createdAt, installation)
  const scope = JSON.stringify({ hostId: installation, owner: { project: projectId } })
  const owner = JSON.stringify(['project', projectId])
  const destination = worldDestination(installation, profile.id, viewer, {
    owner,
    viewer: JSON.stringify([profile.id, null, null, null]),
    host: 'local',
    kind: 'project',
    view: 'lens',
    workspace: access.workspace,
    sessionId: key('knowledge.desktop', access.scope)
  })
  const work = {
    scopeKey,
    actor,
    passive,
    instructed,
    legacy: { viewer, scope, destination },
    request
  }
  const storage = profileStorage(host.profileDir)
  if (
    !['worldCommit', 'page.show', 'check.evaluate', 'check.upsert', 'compare'].includes(
      request.action
    )
  ) {
    return storage.lens(work, host.current, host.signal)
  }
  return storage.lensTurn(scopeKey, host.current, host.signal, async (send, lifetime) => {
    check(host)
    if (
      request.action === 'worldCommit' &&
      !(await send({ ...work, request: { action: 'hasEnabledChecks' } }))
    ) {
      return false
    }
    const { openWorldBinding } = await import('../knowledge/world-exchange')
    const configuration = configurationLifetime(owner)
    for (let attempt = 0; ; attempt++) {
      const signal = worldReadLifetime(lifetime, projectId)
      let world: LensWork['world']
      try {
        world = (await openWorldBinding(access, signal, actor === 'user')).toSnapshot()
      } catch {
        check(host)
      }
      // A simultaneous World save can invalidate preparation. Never retry a dispatched write.
      if (signal.aborted && !attempt && !lifetime.aborted && !configuration.aborted) {
        continue
      }
      signal.throwIfAborted()
      check(host)
      return send({ ...work, world }, signal)
    }
  })
}

export async function readLensRules(host: LensHost) {
  const body = await dispatch(host, { action: 'activeRules' })
  return typeof body === 'string' ? body : undefined
}
export async function hasLensContent(host: LensHost) {
  return (await dispatch(host, { action: 'hasContent' })) === true
}
export async function onWorldCommit(host: LensHost) {
  return (await dispatch(host, { action: 'worldCommit' })) === true
}

export async function executeLens(host: LensHost, input: unknown): Promise<unknown> {
  check(host)
  const request: LensRequest = parseInput(() => lensRequest.parse(input))
  requireThat(!host.passive || (host.actor === 'agent' && isLensLookup(request)), 'denied')
  const { access, signal } = host
  parseInput(() => validateLensInput(request))
  if (host.actor === 'agent' && request.input?.userInstructed === true) {
    return withLensInstruction(access.session, request, () => dispatch(host, request, true))
  }
  if (
    request.action === 'world.import' ||
    request.action === 'world.export' ||
    request.action === 'world.imports'
  ) {
    const { exportWorld, importWorldBundle, listWorldImports, decodeWorldBundle } =
      await import('../knowledge/world-exchange')
    check(host)
    switch (request.action) {
      case 'world.export':
        return { bundle: await exportWorld(access, signal) }
      case 'world.imports':
        requireThat(host.actor === 'user', 'denied')
        return listWorldImports(access, signal)
      case 'world.import': {
        requireThat(request.bundle, 'invalid')
        if (request.input?.previewOnly === true) {
          requireThat(host.actor === 'user', 'denied')
          const { sha256 } = decodeWorldBundle(request.bundle)
          const worlds = await listWorldImports(access, signal)
          return worlds.some((w) => w.sha256 === sha256) ? { imported: false } : { preview: true }
        }
        const result = await importWorldBundle(access, signal, request.bundle)
        const lensAlert =
          result.imported && host.actor === 'user' && (await onWorldCommit(host).catch(() => false))
        return { ...result, lensAlert }
      }
    }
  }
  return dispatch(host, request)
}
