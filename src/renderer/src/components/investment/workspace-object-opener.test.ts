import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { selectActiveTabForWorktree } from '@/store/slices/tabs/active-tab-selection'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import type {
  Tab,
  TabGroup,
  TabGroupLayoutNode
} from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { viewEntity } from './investment-state'
import type { Context } from './investment-context'
import { objectEntityId, parseInvestmentEntityId } from './workspace-object-ref'
import {
  findSafeAdjacentRevealGroup,
  isProtectedRevealTargetTab
} from './workspace-object-placement'
import { openWorkspaceObject } from './workspace-object-opener'

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: async () => ({}),
  callRuntimeRpcResponse: async () => ({ ok: true, result: {} })
}))

const WORKSPACE_KEY = 'folder:research-1'

const TEST_SCOPE: Context = {
  viewer: JSON.stringify(['p1', null, null, null]),
  host: 'local',
  kind: 'project',
  owner: JSON.stringify(['folder', 'research-1']),
  workspace: WORKSPACE_KEY,
  title: 'My Research',
  workspaceName: 'My Research',
  hostName: 'This Mac'
}

function makeTab(
  overrides: Partial<Tab> & Pick<Tab, 'id' | 'entityId' | 'groupId' | 'contentType'>
): Tab {
  return {
    worktreeId: WORKSPACE_KEY,
    label: overrides.id,
    customLabel: null,
    color: null,
    sortOrder: 0,
    createdAt: 1,
    executionHostId: 'local',
    ...overrides
  }
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('workspace object identity codec', () => {
  it('preserves legacy viewEntity format for default singletons', () => {
    const legacySingletons = [
      { kind: 'portfolio' as const, objectId: 'portfolio', view: 'portfolio' as const },
      { kind: 'watchlist' as const, objectId: 'watch', view: 'watch' as const },
      { kind: 'world' as const, objectId: 'world', view: 'world' as const },
      { kind: 'lens' as const, objectId: 'lens', view: 'lens' as const },
      { kind: 'setup' as const, objectId: 'setup', view: 'setup' as const }
    ]

    for (const entry of legacySingletons) {
      const encoded = objectEntityId(TEST_SCOPE, { kind: entry.kind, objectId: entry.objectId })
      expect(encoded).toBe(viewEntity(TEST_SCOPE, entry.view))
      const parsed = parseInvestmentEntityId(encoded)
      expect(parsed).toEqual({
        host: 'local',
        ownerKind: 'project',
        owner: TEST_SCOPE.owner,
        instance: undefined,
        ref: { kind: entry.kind, objectId: entry.view },
        legacyView: entry.view
      })
    }
  })

  it('encodes multi-instance and versioned refs as investment-v2 with round-trip distinctness', () => {
    const refA = {
      kind: 'chart' as const,
      objectId: 'NVDA',
      revision: 'v2026.10.29-snapshot',
      viewId: 'cmp-1'
    }
    const refB = {
      kind: 'chart' as const,
      objectId: 'NVDA',
      revision: 'v2026.10.30-live',
      viewId: 'cmp-2'
    }
    const entityA = objectEntityId(TEST_SCOPE, refA)
    const entityB = objectEntityId(TEST_SCOPE, refB)
    expect(entityA).not.toBe(entityB)

    const parsedA = parseInvestmentEntityId(entityA)
    expect(parsedA).toEqual({
      host: 'local',
      ownerKind: 'project',
      owner: TEST_SCOPE.owner,
      instance: undefined,
      ref: refA
    })

    const versionedPortfolio = objectEntityId(TEST_SCOPE, {
      kind: 'portfolio',
      objectId: 'portfolio',
      revision: 'draft-2'
    })
    expect(versionedPortfolio).not.toBe(viewEntity(TEST_SCOPE, 'portfolio'))
    expect(parseInvestmentEntityId(versionedPortfolio)?.ref.revision).toBe('draft-2')
  })
})

describe('workspace object placement and focusless agent reveal', () => {
  it('protects pinned tabs, dirty editors, and portfolio/world review tabs', () => {
    const pinned = makeTab({
      id: 't-pin',
      entityId: 'x',
      groupId: 'g-right',
      contentType: 'browser',
      isPinned: true
    })
    const dirty = makeTab({
      id: 't-dirty',
      entityId: '/tmp/notes.md',
      groupId: 'g-right',
      contentType: 'editor'
    })
    const portfolio = makeTab({
      id: 't-port',
      entityId: viewEntity(TEST_SCOPE, 'portfolio'),
      groupId: 'g-right',
      contentType: 'investment'
    })
    const chart = makeTab({
      id: 't-chart',
      entityId: objectEntityId(TEST_SCOPE, { kind: 'chart', objectId: 'NVDA' }),
      groupId: 'g-right',
      contentType: 'investment'
    })

    const dirtySet = new Set(['/tmp/notes.md'])
    expect(isProtectedRevealTargetTab(pinned, dirtySet)).toBe(true)
    expect(isProtectedRevealTargetTab(dirty, dirtySet)).toBe(true)
    expect(isProtectedRevealTargetTab(portfolio, dirtySet)).toBe(true)
    expect(isProtectedRevealTargetTab(chart, dirtySet)).toBe(false)

    const groups: TabGroup[] = [
      { id: 'g-left', worktreeId: WORKSPACE_KEY, activeTabId: 't-chat', tabOrder: ['t-chat'] },
      {
        id: 'g-right',
        worktreeId: WORKSPACE_KEY,
        activeTabId: portfolio.id,
        tabOrder: [portfolio.id]
      }
    ]
    const layout: TabGroupLayoutNode = {
      type: 'split',
      direction: 'horizontal',
      first: { type: 'leaf', groupId: 'g-left' },
      second: { type: 'leaf', groupId: 'g-right' }
    }
    expect(
      findSafeAdjacentRevealGroup({
        groups,
        tabs: [portfolio],
        layout,
        dirtyFileIds: dirtySet,
        agentRevealedTabIds: new Set([portfolio.id]),
        sourceGroupId: 'g-left'
      })
    ).toBeNull()
  })

  it('opens agent reveals focuslessly beside chat without stealing focus or displacing protected panes', () => {
    useAppStore.setState({
      fetchFolderWorkspaces: async () => {},
      folderWorkspaces: [makeFolderWorkspace({ id: 'research-1', executionHostId: 'local' })]
    })
    useAppStore.getState().setActiveFolderWorkspace('research-1')

    const chatTab = useAppStore.getState().createUnifiedTab(WORKSPACE_KEY, 'agent-session', {
      entityId: 'chat-session-1',
      agentSessionAgent: 'codex',
      executionHostId: 'local'
    })
    const stateAfterChat = useAppStore.getState()
    const sourceGroupId = chatTab.groupId
    expect(selectActiveTabForWorktree(stateAfterChat, WORKSPACE_KEY)?.id).toBe(chatTab.id)
    expect(stateAfterChat.activeGroupIdByWorktree[WORKSPACE_KEY]).toBe(sourceGroupId)

    const revealResult = openWorkspaceObject(
      TEST_SCOPE,
      { kind: 'chart', objectId: 'NVDA', label: 'NVDA' },
      'reveal',
      { kind: 'agent', sessionId: 'chat-session-1', sourceGroupId }
    )
    expect(revealResult.status).toBe('opened')
    if (revealResult.status === 'opened') {
      expect(revealResult.focused).toBe(false)
      expect(revealResult.groupId).not.toBe(sourceGroupId)
    }

    // Active focus must remain on the chat session tab & group.
    const stateAfterReveal = useAppStore.getState()
    expect(selectActiveTabForWorktree(stateAfterReveal, WORKSPACE_KEY)?.id).toBe(chatTab.id)
    expect(stateAfterReveal.activeGroupIdByWorktree[WORKSPACE_KEY]).toBe(sourceGroupId)

    // Pinning the revealed neighbor prevents overwriting it with a second different reveal.
    if (revealResult.status === 'opened') {
      const rightGroupId = revealResult.groupId
      useAppStore.getState().pinTab(revealResult.tabId, { layoutOwnerHandled: true })
      const secondReveal = openWorkspaceObject(
        TEST_SCOPE,
        { kind: 'knowledge', objectId: 'briefing-note', label: 'Briefing' },
        'reveal',
        { kind: 'agent', sessionId: 'chat-session-1', sourceGroupId }
      )
      expect(secondReveal).toEqual({ status: 'offer-link', reason: 'no-safe-target' })
      expect(
        useAppStore.getState().groupsByWorktree[WORKSPACE_KEY]?.find((g) => g.id === rightGroupId)
          ?.activeTabId
      ).toBe(revealResult.tabId)
    }

    // User compare click opens a second distinct instance and focuses it.
    const compareResult = openWorkspaceObject(
      TEST_SCOPE,
      { kind: 'chart', objectId: 'NVDA', label: 'NVDA' },
      'compare',
      { kind: 'user', sourceGroupId }
    )
    expect(compareResult.status).toBe('opened')
    if (compareResult.status === 'opened' && revealResult.status === 'opened') {
      expect(compareResult.focused).toBe(true)
      expect(compareResult.tabId).not.toBe(revealResult.tabId)
      expect(selectActiveTabForWorktree(useAppStore.getState(), WORKSPACE_KEY)?.id).toBe(
        compareResult.tabId
      )
    }
  })
})
