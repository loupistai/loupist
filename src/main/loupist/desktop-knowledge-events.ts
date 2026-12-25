import { worldProcessor } from './knowledge/desktop-processor'
import { notify } from './desktop-controls'
import { workspaceKnowledgeClient } from './desktop-knowledge-graph'
import type { createWorkspaceRoom } from './desktop-room'
import { desktopReader, type Access } from './workspace-access'
import { authorized, onKnowledgeCommit } from './world/publisher'

export function watchRoomCommits(
  rooms: ReadonlyMap<string, ReturnType<typeof createWorkspaceRoom>>
) {
  return onKnowledgeCommit((scope, cause) => {
    if (scope.kind !== 'project') {
      return
    }
    let refresh: Promise<boolean> | undefined
    if (cause) {
      const source = Array.from(rooms.values()).find(
        (r) => r.current() && r.worldOwner === scope.owner && r.workspace === scope.workspace
      )
      refresh = source?.refreshChecks(cause).catch(() => false)
    }
    for (const target of rooms.values()) {
      if (target.current() && target.worldOwner === scope.owner) {
        const { workspace } = target
        refresh ??= target.refreshChecks().catch(() => false)
        void refresh.then((alert) => {
          if (target.current()) {
            notify({ workspace, domain: 'knowledge', ...(alert && { lensAlert: true }) })
          }
        })
      }
    }
  })
}

export function watchWorldContent() {
  const worldContentCache = new Map<string, { owner: string; scope: string; value?: boolean }>()

  const invalidateContent = (workspace?: string) => {
    if (workspace) {
      worldContentCache.delete(workspace)
    } else {
      worldContentCache.clear()
    }
  }

  async function hasWorldContent(a: Access, liveSignal: AbortSignal): Promise<boolean> {
    const cached = worldContentCache.get(a.workspace)
    if (cached?.scope === a.scope && cached.value !== undefined) {
      return cached.value
    }
    if (!workspaceKnowledgeClient()) {
      return false
    }
    const entry = { owner: JSON.stringify(['project', a.projectId]), scope: a.scope }
    worldContentCache.set(a.workspace, entry)
    const has = await desktopReader(a, liveSignal)('world', async (context) => {
      const { hasContent } = await authorized(
        context,
        { scope: context.scope, purpose: 'editor', passive: true, includeRevisions: false },
        context.signal
      )
      return hasContent === true
    })
    if (worldContentCache.get(a.workspace) === entry) {
      worldContentCache.set(a.workspace, { ...entry, value: has })
    }
    return has
  }

  const uncommit = onKnowledgeCommit(({ owner }) => {
    for (const [workspace, cached] of worldContentCache) {
      if (cached.owner === owner) {
        invalidateContent(workspace)
      }
    }
  })

  return {
    hasWorldContent,
    invalidateContent,
    dispose() {
      uncommit()
      worldContentCache.clear()
    }
  }
}

export function watchQueue(rooms: ReadonlyMap<string, ReturnType<typeof createWorkspaceRoom>>) {
  return worldProcessor.onQueueChanged((owner) => {
    for (const target of rooms.values()) {
      if (target.worldOwner === owner && target.current()) {
        notify({ domain: 'worldQueue', workspace: target.workspace })
      }
    }
  })
}
