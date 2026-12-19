import { key } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import type { Scope } from '../knowledge-operations'

type Lifetime = {
  configuration: AbortController
  visibility: AbortController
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
      published: new WeakMap()
    }
    lifetimes.set(owner, active)
  }
  return active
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
  const previous = active.visibility
  active.visibility = new AbortController()
  previous.abort()
}

export function configurationLifetime(owner: string) {
  return lifetime(owner).configuration.signal
}

export function readLifetime(signal: AbortSignal, owner: string) {
  const { visibility, configuration } = lifetime(owner)
  return AbortSignal.any([signal, visibility.signal, configuration.signal])
}

export function worldReadLifetime(signal: AbortSignal, projectId: string) {
  return readLifetime(signal, JSON.stringify(['project', projectId]))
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
