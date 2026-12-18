import { openMcpServersSettings } from '../settings/navigation/open-mcp-servers-settings'
import { useAppStore } from '@/store'
import {
  parseLoupistObjectLink,
  type LoupistObjectLink
} from '../../../../shared/loupist/object-link'
import {
  toRuntimeExecutionHostId,
  toSshExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { workspaceKey } from './investment-state'
import { resolveInvestmentContextSnapshot, type Context } from './investment-context'
import { investmentSessionTabs, matchesWorkspaceHost } from './investment-sessions'
import { openWorkspaceObject } from './workspace-object-opener'
import { defaultChartRef, type WorkspaceObjectRef } from './workspace-object-ref'
import { openWorkspaceAutomations } from '../automations/open-workspace-automations'

type Source = {
  worktreeId: string
  runtimeEnvironmentId: string | null
  sourceTabId?: string
  sshConnectionId?: string
}

export function openChatObject(url: string, source: Source): boolean {
  return openObject(url, source, 'chat')
}

export function openTerminalObject(url: string, source: Source): boolean {
  return openObject(url, source, 'terminal')
}

export function openEditorObject(
  url: string,
  fileId: string,
  worktreeId: string,
  runtimeEnvironmentId: string | null,
  sshConnectionId?: string
) {
  return openObject(
    url,
    { sourceTabId: fileId, worktreeId, runtimeEnvironmentId, sshConnectionId },
    'editor'
  )
}

function openObject(url: string, source: Source, origin: 'chat' | 'editor' | 'terminal') {
  const link = parseLoupistObjectLink(url)
  const state = useAppStore.getState()
  const scope = resolveInvestmentContextSnapshot(state)
  if (
    !link ||
    !scope ||
    scope.workspace !== source.worktreeId ||
    !source.sourceTabId ||
    (origin !== 'chat' &&
      !source.runtimeEnvironmentId &&
      scope.host !==
        (source.sshConnectionId ? toSshExecutionHostId(source.sshConnectionId) : 'local')) ||
    (source.runtimeEnvironmentId
      ? toRuntimeExecutionHostId(source.runtimeEnvironmentId) !== scope.host
      : scope.host.startsWith('runtime:'))
  ) {
    return false
  }
  const candidates =
    origin === 'chat'
      ? investmentSessionTabs(state, scope).filter(
          (item) => item.id === source.sourceTabId || item.entityId === source.sourceTabId
        )
      : state.unifiedTabsByWorktree[scope.workspace]?.filter((item) => {
          if (item.worktreeId !== scope.workspace) {
            return false
          }
          if (origin === 'terminal') {
            return (
              item.contentType === 'terminal' &&
              item.entityId === source.sourceTabId &&
              matchesWorkspaceHost(state, scope, item) &&
              state.tabsByWorktree[scope.workspace]?.some(
                (terminal) => terminal.id === item.entityId
              )
            )
          }
          return (
            item.contentType === 'editor' &&
            (!item.executionHostId || item.executionHostId === scope.host) &&
            state.openFiles.some(
              (file) =>
                file.id === item.entityId &&
                file.worktreeId === scope.workspace &&
                (file.runtimeEnvironmentId ?? null) === source.runtimeEnvironmentId &&
                (file.id === source.sourceTabId ||
                  file.markdownPreviewSourceFileId === source.sourceTabId)
            )
          )
        })
  const tab = candidates?.find((item) =>
    state.groupsByWorktree[scope.workspace]?.some(
      (group) => group.id === item.groupId && group.activeTabId === item.id
    )
  )
  if (!tab) {
    return false
  }
  return routeObject(link, scope, source.runtimeEnvironmentId, tab.groupId)
}

export function openWikiObject(url: string, expected: Context) {
  const link = parseLoupistObjectLink(url)
  const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
  if (!link || !scope || scope.host !== 'local' || workspaceKey(scope) !== workspaceKey(expected)) {
    return false
  }
  return routeObject(link, scope, null)
}

function routeObject(
  link: LoupistObjectLink,
  scope: Context,
  runtimeEnvironmentId: string | null,
  sourceGroupId?: string
) {
  let ref: WorkspaceObjectRef
  switch (link.kind) {
    case 'mcp':
      if (!runtimeEnvironmentId && scope.host !== 'local') {
        return false
      }
      openMcpServersSettings(
        runtimeEnvironmentId
          ? { kind: 'environment', environmentId: runtimeEnvironmentId }
          : { kind: 'local' },
        link.id
      )
      return true
    case 'automations':
      openWorkspaceAutomations(
        link.id ? { page: 'detail', automationId: link.id, hostId: scope.host } : { page: 'list' }
      )
      return true
    case 'programs':
      if (scope.host !== 'local' || scope.kind !== 'project') {
        return false
      }
      openWorkspaceAutomations({
        page: 'list',
        programs: { workspace: scope.workspace, id: link.id }
      })
      return true
    case 'chart':
      ref = link.id
        ? { kind: link.kind, objectId: link.id, revision: link.revision }
        : defaultChartRef()
      break
    case 'knowledge':
      ref = { kind: link.kind, objectId: link.kind }
      break
    case 'world':
      ref = {
        kind: link.kind,
        objectId: link.id ?? link.kind,
        viewId: link.id ? 'entity' : undefined,
        ...(link.graph && { graph: true })
      }
      break
    case 'lens': {
      const id = link.pageId ?? link.id
      ref = { kind: 'lens', objectId: id ?? 'lens', viewId: id ? 'selection' : undefined }
      break
    }
    case 'portfolio':
    case 'watchlist':
      ref = {
        kind: link.kind,
        objectId: link.id ?? link.kind,
        viewId: link.id ? 'selection' : undefined
      }
      break
  }
  const result = openWorkspaceObject(scope, ref, 'focus', {
    kind: 'user',
    sourceGroupId
  })
  return result.status === 'opened' || result.status === 'reused'
}
