import { z } from 'zod'
import { ProjectQueue } from '../project-queue'
import { parseInput } from '../../../shared/loupist/input-issue'
import { entityRef, lensCheck } from '../../../shared/loupist/lens-wiki'
import {
  lensRequest,
  validateLensInput,
  type LensRequest
} from '../../../shared/loupist/lens-request'
import type { Access } from '../workspace-access'
import { isLensLookup } from '../context/knowledge-access-policy'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { requireThat } from '../contract'
import { lensSource } from './source'
import { profileStorage } from '../storage/client'
import { configurationLifetime, snapshotLifetime, worldReadLifetime } from '../world/lifetime'
import type { LensWork } from './worker'

export type LensHost = {
  profileDir: string
  scopeKey: string
  access: Access
  signal: AbortSignal
  actor: 'user' | 'agent'
  passive?: true
  legacyHistory?: boolean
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

// Keep check removals behind pending upserts without blocking unrelated page reads.
const checkEdits = new ProjectQueue(1024)

async function dispatch(host: LensHost, request: LensWork['request']) {
  check(host)
  const { access, actor, scopeKey, passive } = host
  const { profile, installation, projectId } = access
  const owner = JSON.stringify(['project', projectId])
  const storage = profileStorage(host.profileDir)
  async function reviews() {
    if (passive) {
      return
    }
    const { identityPolicy, bindingLinks } = await import('../knowledge/identity-policy')
    const { activeHints, aliasHints } = await import('../asset-cache/identity-hints')
    const decisions = await identityPolicy(
      storage,
      access.scope,
      access.current,
      host.signal
    ).read()
    if (decisions.identityReviews.length) {
      const { prepareIssuers } = await import('../asset-cache/issuers')
      await prepareIssuers()
    }
    const hints = access.data?.watch
      ? aliasHints(await activeHints(storage, access.data.watch, host.signal))
      : []
    check(host)
    return bindingLinks(decisions.identityReviews, hints)
  }
  const work = {
    scopeKey,
    actor,
    passive,
    legacyHistory: host.legacyHistory,
    direct: actor === 'agent' && access.direct === true && !passive,
    source: actor === 'user' ? lensSource(installation, profile, projectId, scopeKey) : undefined,
    request
  }
  if (
    (request.action !== 'page.show' || request.input?.excerptOnly === true) &&
    !['worldCommit', 'check.evaluate', 'check.upsert', 'compare'].includes(request.action)
  ) {
    if (['page.create', 'page.merge', 'lint'].includes(request.action) && !passive) {
      return storage.lensTurn(
        scopeKey,
        host.current,
        host.signal,
        async (send) => send({ ...work, identityReviews: await reviews() }),
        request.action === 'lint'
      )
    }
    return storage.lens(work, host.current, host.signal)
  }
  if (request.action === 'worldCommit') {
    const enabled = await storage.lens(
      { ...work, request: { action: 'hasEnabledChecks' } },
      host.current,
      host.signal
    )
    check(host)
    if (!enabled) {
      return false
    }
  }
  const reading = isLensLookup(request)
  const configuration = configurationLifetime(owner)
  for (let attempt = 0; ; attempt++) {
    const { refs, generation, lifetime } = await storage.lensTurn(
      scopeKey,
      host.current,
      host.signal,
      async (send, lifetime) => {
        check(host)
        const result = await send({ ...work, bindingRefsOnly: true })
        return {
          ...z.object({ refs: entityRef.array(), generation: z.int() }).parse(result),
          lifetime
        }
      },
      true
    )
    check(host)
    configuration.throwIfAborted()
    const signal = reading
      ? snapshotLifetime(lifetime, owner)
      : worldReadLifetime(lifetime, projectId)
    let dispatched = false
    try {
      const { openWorldBinding } = await import('../knowledge/world-exchange')
      signal.throwIfAborted()
      check(host)
      const { world, worldBindingStatus } = await openWorldBinding(
        access,
        signal,
        actor === 'user',
        refs
      )
      signal.throwIfAborted()
      check(host)
      if (worldBindingStatus.status !== 'ok') {
        const { reason } = worldBindingStatus
        if (!['missing-binary', 'setup-required', 'disabled'].includes(reason)) {
          console.warn('[Loupist] World binding unavailable', reason)
          if (request.action === 'worldCommit') {
            throw new LoupistDomainError('world_binding_unavailable')
          }
        }
      }
      const result = await storage.lensTurn(
        scopeKey,
        host.current,
        signal,
        async (send) => {
          signal.throwIfAborted()
          check(host)
          dispatched = true
          return send({
            ...work,
            world,
            worldBindingStatus,
            identityReviews: await reviews(),
            expectedGeneration: generation,
            expectedRefs: refs
          })
        },
        reading
      )
      signal.throwIfAborted()
      check(host)
      return result
    } catch (error) {
      const stale = error instanceof LoupistDomainError && error.code === 'lens_bindings_changed'
      if (
        attempt >= 3 ||
        lifetime.aborted ||
        configuration.aborted ||
        (!stale && (!signal.aborted || (dispatched && !reading)))
      ) {
        throw error
      }
      check(host)
    }
  }
}

export async function readLensRules(host: LensHost) {
  const body = await dispatch(host, { action: 'activeRules' })
  return typeof body === 'string' ? body : undefined
}
export async function hasLensContent(host: LensHost) {
  return (await dispatch(host, { action: 'hasContent' })) === true
}
export async function onWorldCommit(host: LensHost, pageIds?: string[]) {
  return (await dispatch(host, { action: 'worldCommit', pageIds })) === true
}

export async function collectLensAlerts(host: LensHost, selected?: { pageId: string; id: string }) {
  requireThat(host.actor === 'user' && !host.passive, 'denied')
  const result = await dispatch(host, { action: 'worldCommit', collectTriggers: selected ?? true })
  check(host)
  if (!result) {
    return { alert: false, triggered: [] }
  }
  requireThat(
    typeof result === 'object' && 'alert' in result && 'triggered' in result,
    'invalid_result'
  )
  return {
    alert: result.alert === true,
    triggered: lensCheck.pick({ id: true, createdAt: true }).array().parse(result.triggered)
  }
}

export async function executeLens(host: LensHost, input: unknown): Promise<unknown> {
  check(host)
  const request: LensRequest = parseInput(() => lensRequest.parse(input))
  requireThat(!host.passive || (host.actor === 'agent' && isLensLookup(request)), 'denied')
  const { access, signal } = host
  parseInput(() => validateLensInput(request))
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
      case 'world.imports': {
        requireThat(host.actor === 'user' || access.direct, 'denied')
        const worlds = await listWorldImports(access, signal)
        return host.actor === 'user'
          ? worlds
          : worlds.map(({ sha256, entities, facts, observations }) => ({
              sha256,
              entities: entities.length,
              facts: facts.length,
              observations: observations.length
            }))
      }
      case 'world.import': {
        requireThat(host.actor === 'user' || access.direct, 'denied')
        requireThat(request.bundle, 'invalid')
        if (request.input?.previewOnly === true) {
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
  if (request.action === 'check.upsert' || request.action === 'check.remove') {
    return checkEdits.run(
      JSON.stringify([host.profileDir, host.scopeKey]),
      signal,
      () => dispatch(host, request),
      undefined
    )
  }
  return dispatch(host, request)
}
