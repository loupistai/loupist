import { useMemo, useCallback } from 'react'
import { bookFor } from './investment-books'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import { workspaceOwnerKeys } from '@/lib/workspace/ownership/worktree-runtime-owner-state'
import { useShallow } from '@/store/shallow'
import { useStore } from 'zustand'
import { useAppStore } from '@/store'
import { appStoreActions } from '@/store/actions'
import type { AppState } from '@/store/types'
import { useFrontTab } from '@/hooks/use-front-tab'
import { selectActiveTabBucket } from '@/store/slices/tabs/active-tab-selection'
import { getProjectHostSetupForRepoHost } from '@/store/slices/worktrees/listing/worktree-host-ownership'
import { readBots, readBotsEnabled } from '@/lib/bot-catalog'
import type { Bot } from '../../../../shared/bot-types'
import { resolveWorkspaceAgent } from '../../../../shared/bots/workspace-agent-resolution'
import { useWorkspaceAgent, useBotGroupForWorkspace } from '../bots/bot-workspace'
import { selectExecutionHostDisplayLabel } from '@/runtime/hosts/display/execution-host-display-label'
import { findIndexedRepoOwnerForHost } from '@/lib/workspace/ownership/repo-owner-index'
import {
  findIndexedFolderWorkspaceOwner,
  findIndexedWorktreeOwnerForHost
} from '@/lib/workspace/ownership/worktree-runtime-owner-index'
import { recordedWorkspaceOwner } from '@/lib/workspace/ownership/recorded-workspace-owner'
import { isOwnWorkspaceKey } from '@/lib/workspace/ownership/own-workspace-entries'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import { parseWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { investmentSessionTabs, type SessionScope } from './investment-sessions'
import {
  openWorkspaceObject,
  type OpenWorkspaceObjectResult,
  type WorkspaceObjectIntent,
  type WorkspaceObjectOrigin
} from './workspace-object-opener'
import type { WorkspaceObjectRef } from './workspace-object-ref'
import {
  emptyWorkspace,
  workspaceKey,
  workspaceActions,
  type InvestmentView,
  type Session
} from './investment-state'

export type Context = SessionScope & {
  agent?: Bot
  projectId?: string
  chartDirectory?: string
  title: string
  workspaceName: string
  hostName: string
}

const activeHostKeys = [...workspaceOwnerKeys, 'activeWorkspaceKey'] as const
const contextKeys = [
  ...activeHostKeys,
  'activeOrcaProfileId',
  'orcaProfileAuthStatus',
  'activeView',
  'orcaProfileSwitching',
  'projectHostSetups',
  'projects',
  'runtimeStatusByEnvironmentId',
  'sshTargetLabels',
  'removedSshTargetLabels',
  'sshStateByEnvironment'
] as const

function activeHost(state: Pick<AppState, (typeof activeHostKeys)[number]>) {
  const id = selectActiveTabBucket(state)
  return id && isOwnWorkspaceKey(id)
    ? (state.activeWorkspaceExecutionHostId ?? recordedWorkspaceOwner(state, id))
    : null
}

export function resolveInvestmentContextSnapshot(
  state: AppState,
  includeAutomations = false
): Context | null {
  const id = selectActiveTabBucket(state)
  const host = activeHost(state)
  if (!id || !host) {
    return null
  }
  const bot = readBotsEnabled() ? resolveWorkspaceAgent(readBots(), id, host) : null
  return resolveContext(state, bot, includeAutomations)
}

export function useInvestmentContext(
  includeAutomations = false,
  workspace?: string
): Context | null {
  const id = useAppStoreFields(
    ['activeWorkspaceKey', 'activeWorktreeId'],
    (state) => workspace ?? selectActiveTabBucket(state)
  )
  const host = useAppStoreFields(activeHostKeys, (state) =>
    workspace ? recordedWorkspaceOwner(state, workspace) : activeHost(state)
  )
  const bot = useWorkspaceAgent(id, host ?? undefined)
  const group = useBotGroupForWorkspace(id)
  return useAppStoreFields(
    contextKeys,
    useShallow((state) =>
      group || (!workspace && (selectActiveTabBucket(state) !== id || activeHost(state) !== host))
        ? null
        : resolveContext(state, bot, includeAutomations, workspace)
    )
  )
}

export function resolveReferencedProject(
  state: Pick<AppState, (typeof contextKeys)[number]>,
  workspace: string
) {
  return activeHost(state) === 'local' && isOwnWorkspaceKey(workspace)
    ? resolveContext(state, null, true, workspace)
    : null
}

export function useReferencedProject(workspace: string) {
  return useAppStoreFields(
    contextKeys,
    useShallow((state) => resolveReferencedProject(state, workspace))
  )
}

function resolveContext(
  state: Pick<AppState, (typeof contextKeys)[number]>,
  bot: ReturnType<typeof useWorkspaceAgent>,
  includeAutomations = false,
  reference?: string
): Context | null {
  const id = reference ?? selectActiveTabBucket(state)
  const host = reference ? recordedWorkspaceOwner(state, reference) : activeHost(state)
  const profile = state.activeOrcaProfileId
  const auth = state.orcaProfileAuthStatus
  if (
    !id ||
    !isOwnWorkspaceKey(id) ||
    !host ||
    !profile ||
    (!reference &&
      state.activeView !== 'terminal' &&
      !(includeAutomations && state.activeView === 'automations')) ||
    state.orcaProfileSwitching ||
    (auth && auth.activeProfileId !== profile)
  ) {
    return null
  }
  const viewer = JSON.stringify([
    profile,
    auth?.cloud?.userId,
    auth?.cloud?.activeOrgId,
    bot?.agent.shareViewer?.accountId
  ])
  const base = {
    viewer,
    workspace: id,
    host,
    hostName: selectExecutionHostDisplayLabel(state, host)
  }
  const parsed = parseWorkspaceKey(id)
  const folder =
    parsed?.type === 'folder'
      ? findIndexedFolderWorkspaceOwner(
          selectFolderWorkspaces(state),
          parsed.folderWorkspaceId,
          host
        )
      : null
  if (bot) {
    if (!bot.isOwnWorkspace || bot.agent.hostId !== host) {
      return null
    }
    return {
      ...base,
      kind: 'bot' as const,
      owner: bot.agent.id,
      agent: bot.agent,
      title: bot.agent.name,
      chartDirectory: folder?.folderPath,
      workspaceName: bot.agent.name
    }
  }
  const worktree = findIndexedWorktreeOwnerForHost(selectWorktreesByRepo(state), id, host)
  if ((!folder && !worktree) || folder?.botOwner || folder?.isArchived || worktree?.isArchived) {
    return null
  }
  const repo = worktree && findIndexedRepoOwnerForHost(state.repos, worktree.repoId, host)
  const projectId =
    folder?.projectId ??
    worktree?.projectId ??
    (repo ? getProjectHostSetupForRepoHost(state, repo.id, host)?.projectId : undefined)
  const title =
    state.projects.find((project) => project.id === projectId)?.displayName ??
    repo?.displayName ??
    folder?.name
  if (!title) {
    return null
  }
  const owner = projectId
    ? JSON.stringify(['project', projectId])
    : JSON.stringify([folder ? 'folder' : 'repo', folder?.id ?? repo?.id])
  return {
    ...base,
    kind: 'project' as const,
    projectId,
    owner,
    title,
    workspaceName: folder?.name ?? worktree?.displayName ?? title,
    chartDirectory: folder?.folderPath ?? worktree?.path,
    instance: worktree?.instanceId
  }
}

function matches(state: AppState, scope: Context) {
  const bot = readBotsEnabled()
    ? resolveWorkspaceAgent(
        readBots(),
        scope.workspace,
        recordedWorkspaceOwner(state, scope.workspace) ?? undefined
      )
    : null
  const live = resolveContext(state, bot, true, scope.workspace)
  return !!live && workspaceKey(live) === workspaceKey(scope)
}

function useObjects(scope: Context) {
  const book = bookFor(scope)
  const assets = useStore(book, (s) => s.assets)
  const openObject = useCallback(
    function openObject(
      ref: WorkspaceObjectRef,
      intent: WorkspaceObjectIntent = 'focus',
      origin: WorkspaceObjectOrigin = { kind: 'user' }
    ): OpenWorkspaceObjectResult {
      return openWorkspaceObject(scope, ref, intent, origin, (latest) => matches(latest, scope))
    },
    [scope]
  )
  return { book, assets, openObject }
}
export function useWorkspaceObjects(scope: Context) {
  return { ...useObjects(scope), active: useFrontTab() }
}

export function useInvestment(scope: Context, tabId?: string) {
  const { book, assets, openObject } = useObjects(scope)
  const key = workspaceKey(scope)
  const statements = useStore(
    book,
    (s) => s.workspaces.get(key)?.statements ?? emptyWorkspace.statements
  )
  const workspace = useMemo(() => ({ ...emptyWorkspace, statements }), [statements])
  const tabs = useAppStoreFields(
    [...workspaceOwnerKeys, 'unifiedTabsByWorktree'],
    useShallow((state) => investmentSessionTabs(state, scope))
  )
  return useMemo(() => {
    const sessions: Session[] = tabs.map((tab) => ({
      id: tab.entityId,
      label: [tab.customLabel ?? tab.label, tab.agentSessionAgent, tab.entityId.slice(-8)]
        .filter(Boolean)
        .join(' · ')
    }))
    const actions = workspaceActions(book, scope, tabId)
    function open(view: InvestmentView, label: string, beside = false) {
      openObject(
        { kind: view === 'watch' ? 'watchlist' : view, objectId: view, label },
        beside ? 'open-beside' : 'focus',
        { kind: 'user' }
      )
    }
    function target(session: string) {
      const state = useAppStore.getState()
      return matches(state, scope)
        ? investmentSessionTabs(state, scope).find((item) => item.entityId === session)
        : undefined
    }
    function returnTo(session: string) {
      const tab = target(session)
      if (tab) {
        appStoreActions.activateTab(tab.id, { worktreeId: scope.workspace })
        appStoreActions.focusGroup(scope.workspace, tab.groupId)
      }
    }
    function canUseSession(session: string) {
      return !!target(session)
    }
    return {
      scope,
      tabId,
      actions,
      workspace,
      sessions,
      assets,
      open,
      openObject,
      returnTo,
      canUseSession
    }
  }, [scope, book, tabId, workspace, tabs, assets, openObject])
}
export type InvestmentModel = ReturnType<typeof useInvestment>
