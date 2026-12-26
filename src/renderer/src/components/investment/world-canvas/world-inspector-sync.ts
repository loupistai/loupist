import { useSyncExternalStore } from 'react'
import type { AuthorityRank } from './world-authority'

type WorldInspectorSnapshot = {
  title: string
  kind: 'entity' | 'supernode' | 'relation' | 'meta'
  highestRank: AuthorityRank
  contestedCount: number
  evidenceCount: number
  hasCustomConnector: boolean
}

const snapshots = new Map<string, WorldInspectorSnapshot>()
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) {
    listener()
  }
}

export function publishWorldInspectorSnapshot(
  scopeKey: string,
  snapshot: WorldInspectorSnapshot | null
): void {
  const prev = snapshots.get(scopeKey)
  if (snapshot === null) {
    if (!prev) {
      return
    }
    snapshots.delete(scopeKey)
    emitChange()
    return
  }
  if (
    prev &&
    prev.title === snapshot.title &&
    prev.kind === snapshot.kind &&
    prev.highestRank === snapshot.highestRank &&
    prev.contestedCount === snapshot.contestedCount &&
    prev.evidenceCount === snapshot.evidenceCount &&
    prev.hasCustomConnector === snapshot.hasCustomConnector
  ) {
    return
  }
  snapshots.set(scopeKey, snapshot)
  emitChange()
}

export function useWorldInspectorSnapshot(scopeKey: string | null): WorldInspectorSnapshot | null {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
      }
    },
    () => (scopeKey ? (snapshots.get(scopeKey) ?? null) : null),
    () => null
  )
}
