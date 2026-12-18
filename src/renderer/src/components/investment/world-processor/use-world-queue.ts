import { useCallback, useSyncExternalStore } from 'react'
import type { WorldProcessingQueue } from '../../../../../shared/world-processing'

type QueueSubscription = {
  listeners: Set<() => void>
  snapshot?: WorldProcessingQueue
  dispose: () => void
}

const queues = new Map<string, QueueSubscription>()

function subscribe(workspace: string, listener: () => void) {
  const api = window.api?.loupist
  if (!workspace || !api?.onWorldQueueChanged) {
    return () => {}
  }
  const existing = queues.get(workspace)
  if (existing) {
    existing.listeners.add(listener)
  } else {
    let latest = 0
    const publish = (snapshot?: WorldProcessingQueue) => {
      entry.snapshot = snapshot
      entry.listeners.forEach((notify) => notify())
    }
    const refresh = async () => {
      const ticket = ++latest
      const snapshot = await api.worldQueue({ selector: `id:${workspace}` }).catch(() => undefined)
      if (ticket === latest) {
        publish(snapshot)
      }
    }
    const stopQueue = api.onWorldQueueChanged((changed) => {
      if (changed === workspace) {
        void refresh()
      }
    })
    const stopAccess = api.subscribe((notice) => {
      if (notice.workspace !== workspace || notice.domain !== 'knowledge') {
        return
      }
      if (notice.revoked) {
        publish()
      }
      if (!entry.snapshot) {
        void refresh()
      }
    })
    const entry: QueueSubscription = {
      listeners: new Set([listener]),
      dispose() {
        latest++
        stopQueue()
        stopAccess()
      }
    }
    queues.set(workspace, entry)
    void refresh()
  }
  return () => {
    const entry = queues.get(workspace)
    if (entry?.listeners.delete(listener) && !entry.listeners.size) {
      entry.dispose()
      queues.delete(workspace)
    }
  }
}

export function useWorldQueue(workspace: string) {
  return useSyncExternalStore(
    useCallback((listener) => subscribe(workspace, listener), [workspace]),
    () => queues.get(workspace)?.snapshot,
    () => undefined
  )
}

export function worldQueueSize(queue?: WorldProcessingQueue): number {
  return queue ? Number(Boolean(queue.active)) + queue.queued.length : 0
}
