import type { OpenWorkspaceObjectResult } from '../../../../shared/chart-placement'
import { rememberKnowledgeTab } from './knowledge-tab'
import { currentListingLabel } from './use-project-watch'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { useAppStore } from '@/store'
import { patchTab } from '@/store/slices/tabs/tab-group-state'
import { recordLayoutApply } from '@/runtime/workspace-layout/commands/layout-apply-send'
import { noteDesktopCreatedServerTab } from '@/store/workspace-layout/frames/desktop-created-server-tabs'
import { parseExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { TabsSlice } from '@/store/slices/tabs/tabs-slice-contract'
import {
  findNeighbor,
  resolveLinkOpenSidePlacement
} from '@/lib/links/placement/adjacent-link-open-group'
import { cancelPendingBotThreadOpen } from '@/lib/agent-session/open/bot-thread-open-lifecycle'
import { cancelPendingChatOpen } from '@/lib/agent-session/open/chat-open-intent'
import { clearClientHostedBrowserRowSelection } from '@/runtime/browser/client-hosting/client-hosted-browser-row-state'
import { investmentSessionTabs } from './investment-sessions'
import type { Context } from './investment-context'
import { collectLeafRects, findSafeAdjacentRevealGroup } from './workspace-object-placement'
import {
  isEmptyChartObjectId,
  isPortfolioDestination,
  isPortfolioTab,
  isWorldTab,
  isWorldDestination,
  objectEntityId,
  type WorkspaceObjectRef
} from './workspace-object-ref'

export type WorkspaceObjectIntent = 'reveal' | 'focus' | 'open-beside' | 'compare'

export type WorkspaceObjectOrigin =
  | { kind: 'user'; sourceGroupId?: string; targetGroupId?: string }
  | { kind: 'local-cli'; sourceGroupId: string }
  | { kind: 'agent'; sessionId: string; sourceGroupId: string; requestId?: string }

export type { OpenWorkspaceObjectResult } from '../../../../shared/chart-placement'

// Window-local set of tabs created purely as focusless agent reveals; avoids cross-kind `isPreview` collisions.
const agentRevealedTabIds = new Set<string>()

export function markWorkspaceObjectTabUserOwned(tabId: string): void {
  agentRevealedTabIds.delete(tabId)
}

function defaultLabelForRef(ref: WorkspaceObjectRef): string {
  if (ref.label?.trim()) {
    return ref.label.trim()
  }
  switch (ref.kind) {
    case 'chart':
      return isEmptyChartObjectId(ref.objectId) ? 'Charts' : ref.objectId
    case 'world':
      return 'World'
    case 'knowledge':
      return ref.objectId === 'knowledge' ? 'Knowledge' : ref.objectId
    case 'portfolio':
      return 'Portfolio'
    case 'watchlist':
      return 'Watchlist'
    case 'lens':
      return 'Lens'
    case 'setup':
      return 'My Rules'
  }
}

const destinations = new EventTarget()
export function onWorkspaceObjectReopen(tabId: string, open: () => void) {
  destinations.addEventListener(tabId, open)
  return () => destinations.removeEventListener(tabId, open)
}

function createInvestmentTab(
  worktreeId: string,
  init: NonNullable<Parameters<TabsSlice['createUnifiedTab']>[2]>
) {
  const state = useAppStore.getState()
  const tab = state.createUnifiedTab(worktreeId, 'investment', init)
  const host = parseExecutionHostId(tab.executionHostId)
  // The paired host does not own this desktop's research objects.
  if (host?.kind === 'runtime') {
    noteDesktopCreatedServerTab(host.environmentId, worktreeId, tab.id)
  } else {
    recordLayoutApply(state, worktreeId, {
      type: 'openInvestmentTab',
      tabId: tab.id,
      entityId: tab.entityId,
      groupId: tab.groupId,
      createdAt: tab.createdAt,
      index: tab.sortOrder,
      ...(init.split && {
        split: { besideGroupId: init.split.sourceGroupId, direction: init.split.splitDirection }
      })
    })
  }
  return tab
}

export function openWorkspaceObject(
  scope: Context,
  ref: WorkspaceObjectRef,
  intent: WorkspaceObjectIntent,
  origin: WorkspaceObjectOrigin,
  assertLiveScope?: (state: ReturnType<typeof useAppStore.getState>) => boolean
): OpenWorkspaceObjectResult {
  const state = useAppStore.getState()
  if (assertLiveScope && !assertLiveScope(state)) {
    return { status: 'rejected', reason: 'scope-mismatch' }
  }

  const worktreeId = scope.workspace
  const effectiveRef: WorkspaceObjectRef =
    intent === 'compare' ? { ...ref, viewId: createNonSecureContextUuid() } : ref
  const entityId = objectEntityId(scope, effectiveRef)
  const portfolio = isPortfolioDestination(effectiveRef)
  const world = isWorldDestination(effectiveRef)
  const label =
    (effectiveRef.kind === 'chart' && effectiveRef.objectId.startsWith('watch:')
      ? currentListingLabel(scope, effectiveRef.objectId)
      : undefined) ?? defaultLabelForRef(effectiveRef)
  const existingTabs = state.unifiedTabsByWorktree[worktreeId] ?? []
  const groups = state.groupsByWorktree[worktreeId] ?? []

  if (origin.kind !== 'user') {
    if (intent !== 'reveal') {
      return { status: 'rejected', reason: 'invalid-origin' }
    }
    const validSession =
      origin.kind === 'local-cli'
        ? scope.host === 'local' &&
          scope.kind === 'project' &&
          groups.some((g) => g.id === origin.sourceGroupId)
        : investmentSessionTabs(state, scope).some(
            (tab) => tab.entityId === origin.sessionId && tab.groupId === origin.sourceGroupId
          )
    if (!validSession) {
      return { status: 'rejected', reason: 'invalid-origin' }
    }
    const rects = collectLeafRects(state.layoutByWorktree[worktreeId])
    const sourceRect = rects.get(origin.sourceGroupId)
    const matchingTabs = existingTabs.filter(
      (tab) =>
        tab.contentType === 'investment' &&
        tab.executionHostId === scope.host &&
        (tab.entityId === entityId || (portfolio && isPortfolioTab(scope, tab.entityId)))
    )
    for (const candidate of matchingTabs) {
      if (candidate.groupId === origin.sourceGroupId || candidate.entityId !== entityId) {
        continue
      }
      const group = groups.find((item) => item.id === candidate.groupId)
      const targetRect = rects.get(candidate.groupId)
      const adjacent = Boolean(sourceRect && targetRect && findNeighbor(sourceRect, targetRect))
      if (adjacent && group?.activeTabId === candidate.id) {
        return {
          status: 'reused',
          tabId: candidate.id,
          groupId: candidate.groupId,
          focused: false
        }
      }
    }
    if (matchingTabs.length > 0) {
      return { status: 'offer-link', reason: 'hidden-in-occupied-group' }
    }

    const dirtyFileIds = new Set(
      (state.openFiles ?? []).filter((file) => file.isDirty).map((file) => file.id)
    )
    const singleGroupOnly = groups.length <= 1
    const neighbor = singleGroupOnly
      ? null
      : findSafeAdjacentRevealGroup({
          groups,
          tabs: existingTabs,
          layout: state.layoutByWorktree[worktreeId],
          dirtyFileIds,
          agentRevealedTabIds,
          sourceGroupId: origin.sourceGroupId
        })
    if (!singleGroupOnly && !neighbor) {
      return { status: 'offer-link', reason: 'no-safe-target' }
    }

    const created = createInvestmentTab(worktreeId, {
      entityId,
      executionHostId: scope.host,
      label,
      validatePlacement: (latest) => {
        if (assertLiveScope && !assertLiveScope(latest)) {
          throw new Error('Workspace scope changed before reveal committed')
        }
      },
      ...(singleGroupOnly
        ? {
            split: {
              sourceGroupId: origin.sourceGroupId,
              splitDirection: 'right',
              activate: false
            }
          }
        : { targetGroupId: neighbor!.groupId }),
      activate: false,
      showInGroup: true,
      recordInteraction: false
    })
    agentRevealedTabIds.add(created.id)
    return {
      status: 'opened',
      tabId: created.id,
      groupId: created.groupId,
      focused: false
    }
  }

  // Deliberate user action: clear pending thread opens and focus the opened/reused pane.
  cancelPendingBotThreadOpen()
  cancelPendingChatOpen()
  clearClientHostedBrowserRowSelection()

  const sourceGroupId = origin.sourceGroupId ?? state.activeGroupIdByWorktree[worktreeId]
  const placement =
    intent === 'open-beside' || intent === 'compare'
      ? resolveLinkOpenSidePlacement({
          groups,
          layout: state.layoutByWorktree[worktreeId],
          sourceGroupId
        })
      : origin.targetGroupId
        ? { groupId: origin.targetGroupId }
        : null

  const candidates =
    intent === 'compare'
      ? []
      : existingTabs.filter(
          (tab) =>
            tab.contentType === 'investment' &&
            tab.executionHostId === scope.host &&
            (!placement || ('groupId' in placement && placement.groupId === tab.groupId))
        )
  const exact = candidates.find((tab) => tab.entityId === entityId)
  // A deep link selects a destination inside the existing pane, even when it is unmounted.
  const existing =
    exact ??
    (intent === 'focus' && (portfolio || world)
      ? candidates.find((tab) => (world ? isWorldTab : isPortfolioTab)(scope, tab.entityId))
      : undefined)
  if (existing && !exact) {
    useAppStore.setState(
      (latest) => patchTab(latest.unifiedTabsByWorktree, existing.id, { entityId }) ?? latest
    )
    if (parseExecutionHostId(scope.host)?.kind !== 'runtime') {
      recordLayoutApply(state, worktreeId, {
        type: 'openInvestmentTab',
        tabId: existing.id,
        previousEntityId: existing.entityId,
        entityId
      })
    }
  }

  const tab =
    existing ??
    createInvestmentTab(worktreeId, {
      entityId,
      label,
      executionHostId: scope.host,
      ...(placement && 'split' in placement
        ? { split: { ...placement.split, activate: true } }
        : { targetGroupId: placement?.groupId ?? origin.sourceGroupId })
    })
  if (
    existing &&
    existing.label === effectiveRef.objectId &&
    existing.label !== label &&
    effectiveRef.kind === 'chart' &&
    effectiveRef.objectId.startsWith('watch:')
  ) {
    state.setTabLabel(existing.id, label)
  }
  const graph = effectiveRef.graph || (world && effectiveRef.viewId === 'entity')
  if (graph) {
    rememberKnowledgeTab(scope, tab.id, { world: undefined, forceGraph: true })
  }
  if (exact) {
    const page =
      effectiveRef.kind === 'setup' ||
      (effectiveRef.kind === 'lens' && effectiveRef.viewId === 'selection')
    if (page) {
      rememberKnowledgeTab(scope, tab.id, { lens: undefined })
    }
    if (portfolio || graph || page) {
      destinations.dispatchEvent(new Event(tab.id))
    }
  }
  markWorkspaceObjectTabUserOwned(tab.id)
  state.activateTab(tab.id, { worktreeId })
  state.focusGroup(worktreeId, tab.groupId)
  return {
    status: existing ? 'reused' : 'opened',
    tabId: tab.id,
    groupId: tab.groupId,
    focused: true
  }
}
