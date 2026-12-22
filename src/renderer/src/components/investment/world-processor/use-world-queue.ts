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
    let busy = false
    let dirty = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const publish = (snapshot?: WorldProcessingQueue) => {
      entry.snapshot = snapshot
      entry.listeners.forEach((notify) => notify())
    }
    const refresh = async () => {
      if (busy) {
        dirty = true
        return
      }
      busy = true
      const ticket = latest
      const snapshot = await api.worldQueue({ selector: `id:${workspace}` }).catch(() => undefined)
      busy = false
      if (ticket === latest) {
        publish(snapshot)
      }
      if (dirty) {
        dirty = false
        void refresh()
      }
    }
    const schedule = () => {
      timer ??= setTimeout(() => {
        timer = undefined
        void refresh()
      }, 250)
    }
    const stopQueue = api.onWorldQueueChanged((changed) => {
      if (changed === workspace) {
        schedule()
      }
    })
    const stopAccess = api.subscribe((notice) => {
      if (notice.workspace !== workspace || notice.domain !== 'knowledge') {
        return
      }
      if (notice.revoked || ('withdrawn' in notice && notice.withdrawn)) {
        latest++
        publish()
        void refresh()
      } else if (!entry.snapshot) {
        schedule()
      }
    })
    const entry: QueueSubscription = {
      listeners: new Set([listener]),
      dispose() {
        latest++
        dirty = false
        clearTimeout(timer)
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
