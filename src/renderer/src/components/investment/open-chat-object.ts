import { openMcpServersSettings } from '../settings/navigation/open-mcp-servers-settings'
import { useAppStore } from '@/store'
import { activateAndRevealWorkspaceWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { isLoupistInvestmentTemplateId } from '../../../../shared/bots/bot-templates'
import {
  parseLoupistObjectLink,
  type LoupistObjectLink
} from '../../../../shared/loupist/object-link'
import {
  toRuntimeExecutionHostId,
  toSshExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { workspaceKey } from './investment-state'
import {
  resolveInvestmentContextSnapshot,
  resolveReferencedProject,
  type Context
} from './investment-context'
import { investmentSessionTabs, matchesWorkspaceHost } from './investment-sessions'
import { openWorkspaceObject } from './workspace-object-opener'
import { defaultChartRef, type WorkspaceObjectRef } from './workspace-object-ref'
import { openWorkspaceAutomations } from '../automations/open-workspace-automations'
import { openInlineObjectLinkDrawer } from './programs/chat-object-drawer-store'

type Source = {
  worktreeId: string
  runtimeEnvironmentId: string | null
  sourceTabId?: string
  sshConnectionId?: string
}

export async function openChatObject(url: string, source: Source, replyAt?: number) {
  const link = parseLoupistObjectLink(url)
  const origin = resolveSource(source, 'chat')
  if (!link || !origin) {
    return false
  }
  const { scope, tab } = origin
  const bot = scope.agent
  if (
    !bot ||
    !isLoupistInvestmentTemplateId(bot.templateId) ||
    !['chart', 'programs', 'watchlist', 'portfolio', 'world', 'lens'].includes(link.kind)
  ) {
    return routeObject(link, scope, source.runtimeEnvironmentId, tab.groupId)
  }
  const saved = bot.investmentSource
  if (
    scope.host !== 'local' ||
    tab.entityId !== bot.chatSessionId ||
    !saved ||
    !replyAt ||
    replyAt < saved.selectedAt
  ) {
    return false
  }
  const view = await window.api.loupist?.botRules?.({ action: 'reference', botId: bot.id })
  const live = resolveSource(source, 'chat')
  const current = live?.scope.agent
  if (
    view?.reference?.workspace !== saved.workspace ||
    view.reference.selectedAt !== saved.selectedAt ||
    !live ||
    workspaceKey(live.scope) !== workspaceKey(scope) ||
    live.tab.id !== tab.id ||
    live.tab.entityId !== tab.entityId ||
    current?.createdAt !== bot.createdAt ||
    current.chatSessionId !== tab.entityId ||
    current.investmentSource?.workspace !== saved.workspace ||
    current.investmentSource.fingerprint !== saved.fingerprint ||
    current.investmentSource.selectedAt !== saved.selectedAt
  ) {
    return false
  }
  const project = resolveReferencedProject(useAppStore.getState(), saved.workspace)
  if (!project) {
    return false
  }
  const outcome = activateAndRevealWorkspaceWithOutcome(saved.workspace, {
    executionHostId: 'local',
    navigationIntent: 'user-open',
    providesInitialSurface: true,
    showWorkspaceList: true
  })
  return 'opened' in outcome && openWikiObject(url, project)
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

function openObject(url: string, source: Source, origin: 'editor' | 'terminal') {
  const link = parseLoupistObjectLink(url)
  const context = resolveSource(source, origin)
  return (
    !!link &&
    !!context &&
    routeObject(link, context.scope, source.runtimeEnvironmentId, context.tab.groupId)
  )
}

function resolveSource(source: Source, origin: 'chat' | 'editor' | 'terminal') {
  const state = useAppStore.getState()
  const scope = resolveInvestmentContextSnapshot(state)
  if (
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
    return null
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
  return tab ? { scope, tab } : null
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
  if (openInlineObjectLinkDrawer(link, scope)) {
    return true
  }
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
