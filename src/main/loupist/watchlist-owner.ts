import type { MarketReader } from './bot-market-read'
import { botOwnerOf } from '../bots/bot-workspace-place'
import { isBotsProjectGroup } from '../bots/bot-home'
import type { mainProcessState } from '../startup/main-process-state'
import { key, requireThat } from './contract'

type Core = typeof mainProcessState.core

export async function resolveWatchOwner(
  runtime: NonNullable<Core['runtime']>,
  store: NonNullable<typeof mainProcessState.store>,
  selector: string,
  reader?: MarketReader
) {
  const target =
    selector === 'id:@source' && reader?.source ? `id:${reader.source.workspace}` : selector
  const workspace = await runtime.resolveTerminalWorkspaceLaunchScope(target, undefined, {
    readOnly: true
  })
  const { repo, folderWorkspace: folder } = workspace
  requireThat(!workspace.connectionId && (folder || repo), 'unsupported_host')
  const resolve = () => {
    let projectId: string | undefined
    if (folder) {
      const current = store.getFolderWorkspace(folder.id)
      if (
        !current ||
        current.isArchived ||
        current.botOwner ||
        current.connectionId ||
        (current.executionHostId ?? 'local') !== 'local' ||
        current.folderPath !== folder.folderPath ||
        current.createdAt !== folder.createdAt
      ) {
        return
      }
      projectId = current.projectId
      if (!projectId) {
        return { id: JSON.stringify(['folder', folder.id]), createdAt: current.createdAt }
      }
    } else if (repo) {
      const current = store.getRepoForHost(repo.id, 'local')
      if (
        !current ||
        current.connectionId ||
        (current.executionHostId ?? 'local') !== 'local' ||
        current.orcadRetained ||
        current.path !== repo.path ||
        current.addedAt !== repo.addedAt
      ) {
        return
      }
      const setups = store
        .getProjectHostSetups()
        .filter((s) => s.hostId === 'local' && s.repoId === repo.id)
      if (!setups.length) {
        return { id: JSON.stringify(['repo', repo.id]), createdAt: current.addedAt }
      }
      const projects = new Set(
        setups
          .filter(
            (s) =>
              s.path === current.path && !s.runtimeOwnerEnvironmentId && s.setupState === 'ready'
          )
          .map((s) => s.projectId)
      )
      if (projects.size !== 1) {
        return
      }
      projectId = [...projects][0]
    }
    return store.getProjects().find((p) => p.id === projectId && !p.cloudTarget)
  }
  const instance = repo
    ? store.peekWorktreeMetaForHost(workspace.id, 'local')?.instanceId
    : undefined
  const isolated = () => {
    if (botOwnerOf(store, { workspaceId: workspace.id })) {
      return true
    }
    const group =
      folder &&
      store
        .getProjectGroups()
        .find((g) => g.id === store.getFolderWorkspace(folder.id)?.projectGroupId)
    return !!(group && (group.connectionId || isBotsProjectGroup(group)))
  }
  const privateWorkspace = isolated()
  const accessible = () => {
    if (isolated() !== privateWorkspace) {
      return false
    }
    if (!reader) {
      return true
    }
    if (reader.workspaceId !== undefined) {
      return workspace.id === reader.workspaceId && reader.current()
    }
    return (
      !privateWorkspace &&
      reader.current() &&
      !(repo && store.peekWorktreeMetaForHost(workspace.id, 'local')?.isArchived)
    )
  }
  const owner = resolve()
  requireThat(
    accessible() && (!reader?.projectId || owner?.id === reader.projectId),
    reader?.workspaceId
      ? 'Use the current workspace for this request.'
      : 'This workspace is outside the bot’s reading scope.'
  )
  requireThat(owner, 'Local workspace owner unavailable')
  const fingerprint = key(
    'investment.source',
    owner.id,
    owner.createdAt,
    workspace.id,
    workspace.path,
    instance,
    folder?.createdAt
  )
  requireThat(
    !reader?.source ||
      (reader.source.workspace === workspace.id && reader.source.fingerprint === fingerprint),
    'The linked project changed. Check the link in the bot sidebar.'
  )
  return {
    owner,
    isolated: privateWorkspace ? { owner, workspace: workspace.id, instance } : undefined,
    root: folder ? folder.folderPath : repo!.path,
    fingerprint,
    projectName: 'displayName' in owner ? owner.displayName : repo?.displayName,
    workspace: workspace.id,
    directory: workspace.path,
    instance,
    current: () => {
      if (!accessible()) {
        return false
      }
      const live = resolve()
      return (
        (!repo || store.peekWorktreeMetaForHost(workspace.id, 'local')?.instanceId === instance) &&
        live?.id === owner.id &&
        live.createdAt === owner.createdAt
      )
    }
  }
}
