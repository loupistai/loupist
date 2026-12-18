import type { ChatKnowledgeState, WorkspaceApi } from '../../../../shared/loupist/bridge'

export type KnowledgeSettings = { state?: ChatKnowledgeState; busy: boolean; failed: boolean }

export function watchKnowledgeSettings(
  workspace: string,
  api: Pick<WorkspaceApi, 'subscribe' | 'chatKnowledge'>,
  publish: (settings: KnowledgeSettings) => void
) {
  const request = api.chatKnowledge
  if (!request) {
    return
  }
  const selector = `id:${workspace}`
  let latest = 0
  let saving = false
  let deferred = false
  let state: ChatKnowledgeState | undefined
  const refresh = async (failedTarget?: boolean) => {
    const id = ++latest
    try {
      const next = await request({ selector, action: 'get' })
      if (id === latest) {
        state = next
        publish({
          state,
          busy: false,
          failed: failedTarget !== undefined && next.workspaceDefault !== failedTarget
        })
      }
    } catch {
      // A failed reconciliation cannot invalidate a confirmed save.
    }
  }
  const unsubscribe = api.subscribe((notice) => {
    if (notice.domain !== 'knowledge' || notice.workspace !== workspace) {
      return
    }
    if (notice.revoked) {
      state = undefined
      saving = false
      deferred = false
      publish({ busy: false, failed: false })
      void refresh()
    } else if (notice.chatKnowledge) {
      if (saving) {
        deferred = true
      } else {
        void refresh()
      }
    }
  })
  void refresh()
  return {
    async save(enabled: boolean) {
      if (saving || !state) {
        return
      }
      const id = ++latest
      saving = true
      publish({ state, busy: true, failed: false })
      let saved: ChatKnowledgeState | undefined
      try {
        saved = await request({ selector, action: 'setWorkspaceDefault', enabled })
      } catch {
        // Keep the last confirmed setting until a read confirms the requested value.
      }
      if (id !== latest) {
        return
      }
      saving = false
      state = saved ?? state
      publish({ state, busy: false, failed: !saved })
      if (deferred) {
        deferred = false
        void refresh(saved ? undefined : enabled)
      }
    },
    dispose() {
      latest++
      unsubscribe()
    }
  }
}
