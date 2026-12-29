import { useAppStore } from '@/store'
import { isTabOwnedByThisWindow } from '@/lib/workspace/ownership/window-ownership-client'
import { resolveNativeChatDraftOwner } from '../native-chat/drafts/native-chat-draft-owner'
import { readNativeChatComposerDraft } from '../native-chat/drafts/native-chat-composer-draft-store'
import { workspaceChatTargetFor } from '../native-chat/selection-quotes/native-chat-workspace-selection'
import { isCurrentKnownPaneKey } from '../terminal-pane/notifications/terminal-notification-liveness'
import { resolveInvestmentContextSnapshot, type Context } from './investment-context'
import { matchesWorkspaceHost } from './investment-sessions'
import { workspaceKey } from './investment-state'

// Read on menu open and again on selection. A split terminal may have moved its chat to another leaf.
export function chartTerminalDrafts(scope: Context) {
  const state = useAppStore.getState()
  const active = resolveInvestmentContextSnapshot(state)
  if (
    active?.kind !== 'project' ||
    workspaceKey(active) !== workspaceKey(scope) ||
    active.chartDirectory !== scope.chartDirectory
  ) {
    return []
  }

  const { workspace, host } = scope
  const terminals = (state.unifiedTabsByWorktree[workspace] ?? []).filter(
    (tab) => tab.contentType === 'terminal'
  )
  const candidates = terminals.flatMap((tab) => {
    const tabId = tab.entityId
    const leafId = state.terminalLayoutsByTabId[tabId]?.chatLeafId
    if (
      !leafId ||
      !tabId ||
      tabId.includes(':') ||
      tab.worktreeId !== workspace ||
      !matchesWorkspaceHost(state, scope, tab) ||
      terminals.some((other) => other !== tab && other.entityId === tabId) ||
      !isTabOwnedByThisWindow(workspace, tab.id, host)
    ) {
      return []
    }
    const target = { kind: 'terminal', tabId, leafId } as const
    const chat = workspaceChatTargetFor(state, workspace, target)
    if (chat?.tab !== tab || !isCurrentKnownPaneKey(state, workspace, chat.scopeKey)) {
      return []
    }
    const owner =
      readNativeChatComposerDraft(chat.scopeKey).owner ??
      resolveNativeChatDraftOwner(state, chat.scopeKey)
    if (owner?.workspaceId !== workspace || owner.executionHostId !== host) {
      return []
    }
    return [
      {
        id: JSON.stringify([tab.id, chat.scopeKey]),
        baseLabel: (tab.customLabel ?? tab.label)?.trim() || tab.entityId,
        target
      }
    ]
  })
  const counts = new Map<string, number>()
  for (const item of candidates) {
    counts.set(item.baseLabel, (counts.get(item.baseLabel) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  return candidates.map(({ id, baseLabel, target }) => {
    if ((counts.get(baseLabel) ?? 0) === 1) {
      return { id, label: baseLabel, target }
    }
    const index = (seen.get(baseLabel) ?? 0) + 1
    seen.set(baseLabel, index)
    return { id, label: `${baseLabel} · ${index}`, target }
  })
}
