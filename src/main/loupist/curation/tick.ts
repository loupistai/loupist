import { powerMonitor } from 'electron'
import type { AutomationServiceHandle } from '../../core-desktop/deferred-automation-service'
import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
import { isProgramBackground } from '../program-mode'
import { readSessionKnowledgePolicy } from '../context/chat-knowledge-settings'
import type { StorageClient } from '../storage/client'
import type { createWorkspaceRoom } from '../desktop-room'
import { worldReadLifetime } from '../world/lifetime'
import { notify } from '../desktop-controls'

type Room = ReturnType<typeof createWorkspaceRoom>
export function scheduleCuration(
  service:
    | Pick<AutomationServiceHandle, 'addTickListener' | 'wakeGate' | 'externalProbePriority'>
    | undefined
    | null,
  rooms: Map<string, Room>,
  storage: StorageClient,
  lifetime: () => AbortSignal,
  enabled: (workspace: string) => boolean
) {
  if (!service) {
    return () => {}
  }
  let busy = false
  const open = () => !lifecycle.sealed && !isProgramBackground() && service.wakeGate.settled()
  return service.addTickListener(async () => {
    if (busy || !rooms.size || !open()) {
      return
    }
    const now = Date.now()
    let next: Room | undefined
    for (const room of rooms.values()) {
      if (
        room.maintenance.due <= now &&
        room.current() &&
        (!next || room.maintenance.due < next.maintenance.due)
      ) {
        next = room
      }
    }
    if (!next || powerMonitor.getSystemIdleTime() < 30) {
      return
    }
    const room = next
    const { workspace, maintenance } = room
    const { access } = maintenance
    busy = true
    maintenance.due = now + 15 * 60000
    const signal = worldReadLifetime(
      AbortSignal.any([lifetime(), maintenance.active.signal, AbortSignal.timeout(45000)]),
      access.projectId
    )
    const current = () =>
      !signal.aborted &&
      open() &&
      rooms.get(access.scope) === room &&
      room.current() &&
      enabled(workspace)
    try {
      if (!(await readSessionKnowledgePolicy(workspace, undefined, false)).enabled || !current()) {
        return
      }
      const { maintain } = await import('./run')
      const run = () =>
        maintain(maintenance, storage, signal, current, () =>
          notify({ workspace, domain: 'knowledge' })
        )
      await (service.externalProbePriority ? service.externalProbePriority(run) : run())
    } catch (e) {
      if (
        current() &&
        !(
          e instanceof Error &&
          ['denied', 'stale', 'missing', 'setup-required', 'missing-binary'].includes(e.message)
        )
      ) {
        console.warn(
          '[Loupist] Knowledge maintenance deferred',
          e instanceof Error ? e.name : 'unknown'
        )
      }
    } finally {
      busy = false
    }
  })
}
