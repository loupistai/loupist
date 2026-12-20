import { isMainWindow } from '@/lib/workspace/ownership/window-ownership-identity'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import { useWorkspaceAgent } from '@/components/bots/bot-workspace'
import { findIndexedFolderWorkspaceOwner } from '@/lib/workspace/ownership/worktree-runtime-owner-index'
import { selectFolderWorkspaces } from '@/store/workspaces/catalog/workspace-record-fields'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import type { Bot } from '../../../../../../shared/bot-types'
import type { ChatKnowledgeState } from '../../../../../../shared/loupist/bridge'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import type { NativeChatStructuredComposerTransport } from '../submit/native-chat-structured-composer-transport'

export type NativeChatKnowledgeToggleControl = {
  enabled: boolean
  busy: boolean
  linkedBot?: Bot
  toggle: () => void
}

export function useNativeChatKnowledgeToggle(
  structuredTransport: NativeChatStructuredComposerTransport | undefined,
  disabled: boolean
): NativeChatKnowledgeToggleControl | null {
  const isLocal = structuredTransport?.runtime === 'local'
  const worktreeId = isLocal ? (structuredTransport.worktreeId ?? null) : null
  const sessionId = isLocal ? (structuredTransport.sessionId ?? null) : null
  const botAgent = useWorkspaceAgent(worktreeId, LOCAL_EXECUTION_HOST_ID)
  const folderBotOwned = useAppStoreFields(['folderWorkspaces'], (state) => {
    const scope = worktreeId ? parseWorkspaceKey(worktreeId) : null
    if (scope?.type !== 'folder') {
      return false
    }
    const folder = findIndexedFolderWorkspaceOwner(
      selectFolderWorkspaces(state),
      scope.folderWorkspaceId,
      LOCAL_EXECUTION_HOST_ID
    )
    return Boolean(folder?.botOwner)
  })

  const eligible =
    !disabled &&
    isMainWindow() &&
    isLocal &&
    Boolean(worktreeId) &&
    Boolean(sessionId) &&
    (!botAgent || (botAgent.isOwnWorkspace && !botAgent.agent.shareViewer)) &&
    !folderBotOwned &&
    Boolean(window.api?.loupist?.chatKnowledge)

  const latest = useRef(0)
  const [snapshot, setSnapshot] = useState<{
    workspace: string
    session: string
    state: ChatKnowledgeState
    busy: boolean
  }>()
  const current =
    snapshot?.workspace === worktreeId && snapshot.session === sessionId ? snapshot : undefined
  const state = current?.state
  const busy = current?.busy ?? false

  useEffect(() => {
    const api = window.api?.loupist
    const read = api?.chatKnowledge
    if (!eligible || !api || !read || !worktreeId || !sessionId) {
      setSnapshot(undefined)
      return
    }
    const refresh = async () => {
      const ticket = ++latest.current
      const next = await read({ selector: `id:${worktreeId}`, action: 'get', sessionId }).catch(
        () => undefined
      )
      if (ticket === latest.current) {
        setSnapshot(
          next ? { workspace: worktreeId, session: sessionId, state: next, busy: false } : undefined
        )
      }
    }
    void refresh()
    const unsubscribe = api.subscribe((notice) => {
      if (notice.domain === 'knowledge' && notice.workspace === worktreeId) {
        if (notice.revoked) {
          setSnapshot(undefined)
        }
        void refresh()
      }
    })
    return () => {
      latest.current = latest.current + 1
      unsubscribe()
    }
  }, [eligible, sessionId, worktreeId])

  const toggle = useCallback(() => {
    const update = window.api?.loupist?.chatKnowledge
    if (!eligible || !update || !worktreeId || !sessionId || !state || busy) {
      return
    }
    const nextEnabled = !state.effective
    const nextOverride = nextEnabled === state.workspaceDefault ? null : nextEnabled
    const ticket = ++latest.current
    const scope = { workspace: worktreeId, session: sessionId }
    setSnapshot({
      ...scope,
      busy: true,
      state: { ...state, sessionOverride: nextOverride, effective: nextEnabled }
    })
    void update({
      selector: `id:${worktreeId}`,
      action: 'setSessionOverride',
      sessionId,
      enabled: nextOverride
    })
      .catch(() => state)
      .then((next) => {
        if (ticket === latest.current) {
          setSnapshot({ ...scope, state: next, busy: false })
        }
      })
  }, [busy, eligible, sessionId, state, worktreeId])

  return useMemo(() => {
    if (!eligible || !state) {
      return null
    }
    return {
      linkedBot:
        botAgent?.homeSessionId === sessionId && botAgent?.agent.investmentSource
          ? botAgent.agent
          : undefined,
      enabled: state.effective,
      busy,
      toggle
    }
  }, [botAgent, busy, eligible, sessionId, state, toggle])
}
