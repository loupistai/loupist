import { isStructuredTab } from '../../../../shared/agent-session/view/structured-agent-session-tab'
import { formatAgentTypeLabel } from '../../../../shared/agent-status/presentation/agent-type-label'
import { isHostedBotChatTab } from '../../../../shared/bots/bot-home-tab'
import type { Bot } from '../../../../shared/bot-types'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import {
  isOwnWorkspaceKey,
  ownWorkspaceEntries,
  viewedWorkspaceEntries
} from '@/lib/workspace/ownership/own-workspace-entries'
import {
  hostlessChatsAreLocal,
  recordedWorkspaceOwner
} from '@/lib/workspace/ownership/recorded-workspace-owner'
import type { WorktreeRuntimeOwnerState } from '@/lib/workspace/ownership/worktree-runtime-owner-state'
import type { InvestmentScope, Session } from './investment-state'

type TabBuckets = Record<string, readonly Tab[]>
type SessionState = WorktreeRuntimeOwnerState & { unifiedTabsByWorktree: TabBuckets }
export type SessionScope = InvestmentScope & {
  agent?: Pick<Bot, 'id' | 'folderWorkspaceId' | 'chatSessionId' | 'investmentSource'> & {
    hostId: InvestmentScope['host']
  }
}

// Composer drafts are keyed by session alone, including chats in viewed workspaces.
const ownerCache = new WeakMap<TabBuckets, Map<string, string | null>>()
function sessionOwners(buckets: TabBuckets) {
  const cached = ownerCache.get(buckets)
  if (cached) {
    return cached
  }
  const owners = new Map<string, string | null>()
  for (const [id, tabs] of [...ownWorkspaceEntries(buckets), ...viewedWorkspaceEntries(buckets)]) {
    for (const tab of tabs) {
      if (!isStructuredTab(tab)) {
        continue
      }
      const prior = owners.get(tab.entityId)
      owners.set(tab.entityId, prior === undefined || prior === id ? id : null)
    }
  }
  ownerCache.set(buckets, owners)
  return owners
}

export function matchesWorkspaceHost(state: SessionState, scope: SessionScope, tab: Tab): boolean {
  if (tab.executionHostId) {
    return tab.executionHostId === scope.host
  }
  const restored = state.restoredRuntimeHostIdByWorkspaceSessionKey?.[scope.workspace]
  return (
    (!restored || restored === scope.host) &&
    recordedWorkspaceOwner(state, scope.workspace) === scope.host
  )
}

export function investmentSessionTabs(state: SessionState, scope: SessionScope): Tab[] {
  const { workspace, host, agent } = scope
  const tabs = state.unifiedTabsByWorktree[workspace]
  if (!tabs || !isOwnWorkspaceKey(workspace)) {
    return []
  }
  const local = hostlessChatsAreLocal(state, workspace)
  function owns(tab: Tab) {
    if (tab.worktreeId !== workspace) {
      return false
    }
    if (scope.kind === 'bot') {
      return (
        agent?.id === scope.owner && agent.hostId === host && isHostedBotChatTab(tab, agent, local)
      )
    }
    return matchesWorkspaceHost(state, scope, tab)
  }
  const unique = new Map<string, Tab | null>()
  for (const tab of tabs) {
    if (!isStructuredTab(tab) || !tab.entityId) {
      continue
    }
    const id = tab.entityId
    if (sessionOwners(state.unifiedTabsByWorktree).get(id) !== workspace) {
      continue
    }
    // The chat helper resolves the first row by session ID. Every matching row must be safe.
    if (!owns(tab)) {
      unique.set(id, null)
    } else if (!unique.has(id)) {
      unique.set(id, tab)
    }
  }
  return [...unique.values()].filter((tab) => tab !== null)
}

export function sortWorkspaceSessionTabs(tabs: readonly Tab[]): Tab[] {
  return [...tabs].sort((a, b) => (b.lastFocusedAt ?? 0) - (a.lastFocusedAt ?? 0))
}

export function pickRecentWorkspaceSessionTab(
  state: SessionState,
  scope: SessionScope
): Tab | undefined {
  const ordered = sortWorkspaceSessionTabs(investmentSessionTabs(state, scope))
  const recent = ordered[0]
  return recent && (recent.lastFocusedAt || ordered.length === 1) ? recent : undefined
}

export function formatWorkspaceSessionLabels(
  tabs: readonly Tab[],
  fallbackChatLabel: string
): Session[] {
  const ordered = sortWorkspaceSessionTabs(tabs)
  const baseLabels = ordered.map(
    (tab) =>
      (tab.customLabel ?? tab.label)?.trim() ||
      formatAgentTypeLabel(tab.agentSessionAgent, fallbackChatLabel)
  )
  const baseCounts = new Map<string, number>()
  for (const label of baseLabels) {
    baseCounts.set(label, (baseCounts.get(label) ?? 0) + 1)
  }
  const refinedLabels = ordered.map((tab, index) => {
    const base = baseLabels[index]
    if ((baseCounts.get(base) ?? 0) === 1) {
      return base
    }
    const agentName = formatAgentTypeLabel(tab.agentSessionAgent, '')
    if (agentName && agentName.toLowerCase() !== base.toLowerCase()) {
      return `${base} · ${agentName}`
    }
    return base
  })
  const refinedCounts = new Map<string, number>()
  for (const label of refinedLabels) {
    refinedCounts.set(label, (refinedCounts.get(label) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  return ordered.map((tab, index) => {
    const label = refinedLabels[index]
    if ((refinedCounts.get(label) ?? 0) === 1) {
      return { id: tab.entityId, label }
    }
    const ordinal = (seen.get(label) ?? 0) + 1
    seen.set(label, ordinal)
    return { id: tab.entityId, label: `${label} · ${ordinal}` }
  })
}
