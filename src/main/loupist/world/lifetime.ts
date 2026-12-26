import { restricted as restrictedOrigins } from '../../../shared/loupist/world-disclosure'
import type { AuthorCommand, AuthorResult } from './operation'
import { key } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import type { Scope } from '../knowledge-operations'

type Lifetime = {
  configuration: AbortController
  visibility: AbortController
  revocation: AbortController
  published: WeakMap<WorldContext['client'], string>
}

const lifetimes = new Map<string, Lifetime>()
export type PublicWorldCommit = { id: string; at: number }
type Listener = (scope: WorldContext['scope'], cause?: PublicWorldCommit) => void
const committed = new Set<Listener>()

export function lifetime(owner: string) {
  let active = lifetimes.get(owner)
  if (!active) {
    active = {
      configuration: new AbortController(),
      visibility: new AbortController(),
      revocation: new AbortController(),
      published: new WeakMap()
    }
    lifetimes.set(owner, active)
  }
  return active
}

export function publicSave(input: AuthorCommand, result: AuthorResult) {
  if (
    input.purpose !== 'editor' ||
    input.edit?.op !== 'save' ||
    !input.desktop ||
    input.chat ||
    input.restricted !== false ||
    input.review ||
    input.promote ||
    result.replayed ||
    result.receipt?.requestId !== input.edit.requestId
  ) {
    return
  }
  const id = result.receipt.revisionId
  const row = result.revisions.find((entry) => entry.revisionId === id)
  if (
    row?.audience !== 'public' ||
    !row.current ||
    !row.available ||
    restrictedOrigins(result.origins?.[id])
  ) {
    return
  }
  return { id, at: Date.parse(row.recordedAt) }
}

export function onKnowledgeCommit(listener: Listener) {
  committed.add(listener)
  return () => committed.delete(listener)
}

export function notifyKnowledgeCommit(scope: WorldContext['scope'], cause?: PublicWorldCommit) {
  for (const listener of committed) {
    listener(scope, cause)
  }
}

export function withdraw(owner: string) {
  const active = lifetime(owner)
  const previous = active.revocation
  active.revocation = new AbortController()
  advanceWorld(owner)
  previous.abort()
}

// A single snapshot stays authorized across additions. Replacements revoke both kinds of reads.
export function advanceWorld(owner: string) {
  const active = lifetime(owner)
  const previous = active.visibility
  active.visibility = new AbortController()
  previous.abort()
}

export function configurationLifetime(owner: string) {
  return lifetime(owner).configuration.signal
}

// Node 24 may collect a replaced, aborted source before a listener-free composite is polled.
const grantSources = new WeakMap<AbortSignal, AbortSignal[]>()

export function worldGrantSignal(...sources: AbortSignal[]) {
  const grant = AbortSignal.any(sources)
  grantSources.set(grant, sources)
  return grant
}

export function snapshotLifetime(signal: AbortSignal, owner: string) {
  const { revocation, configuration } = lifetime(owner)
  return worldGrantSignal(signal, revocation.signal, configuration.signal)
}

export function worldReadLifetime(signal: AbortSignal, projectId: string) {
  const { visibility, configuration } = lifetime(JSON.stringify(['project', projectId]))
  return worldGrantSignal(signal, visibility.signal, configuration.signal)
}

export function invalidateWorldConfiguration(heads: Set<string>) {
  return (scope: Scope, revision: number) => {
    if (revision > 0) {
      heads.add(key('knowledge.configured', scope))
    }
    const owner =
      scope.ownerKind === 'project' ? JSON.stringify(['project', scope.projectId]) : scope.projectId
    const previous = lifetimes.get(owner)
    lifetimes.delete(owner)
    previous?.configuration.abort()
  }
}
