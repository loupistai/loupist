import {
  getConnectionExecutionHostId,
  getRepoDialableSshTargetId,
  isOwnedSshTargetId
} from '../../shared/execution-host/execution-host'
import { splitWorktreeIdForFilesystem } from '../../shared/worktree/id'
import { localBindingPath } from './investment-storage'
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
  reader?: MarketReader,
  watchHost = 'local'
) {
  const target =
    selector === 'id:@source' && reader?.source ? `id:${reader.source.workspace}` : selector
  const workspace = await runtime.resolveTerminalWorkspaceLaunchScope(target, undefined, {
    readOnly: true
  })
  const { repo, folderWorkspace: folder } = workspace
  const source = folder ?? repo
  const connection = workspace.connectionId ?? (source && getRepoDialableSshTargetId(source))
  const host = getConnectionExecutionHostId(connection)
  requireThat(host === watchHost && source, 'unsupported_host')
  // SSH watchlists are desktop profile records. Never resolve remote paths through local filesystem APIs.
  if (host !== 'local') {
    requireThat(
      connection && !reader && !isOwnedSshTargetId(connection) && target === `id:${workspace.id}`,
      'unsupported_host'
    )
    const owner = {
      id: JSON.stringify(['ssh', host, folder ? 'folder' : 'repo', folder?.id ?? repo?.id]),
      createdAt: 'folderPath' in source ? source.createdAt : source.addedAt
    }
    const instance = repo
      ? store.peekWorktreeMetaForHost(workspace.id, host)?.instanceId
      : undefined
    const current = () => {
      const record = folder
        ? store.getFolderWorkspace(folder.id)
        : store.getRepoForHost(source.id, host)
      if (
        !record ||
        botOwnerOf(store, {
          workspaceId: workspace.id,
          executionHostId: host,
          instanceId: instance
        }) ||
        (record.connectionId != null && record.connectionId !== connection) ||
        getRepoDialableSshTargetId(record) !== connection ||
        (record.executionHostId ?? host) !== host
      ) {
        return false
      }
      if ('folderPath' in record) {
        const group = store.getProjectGroups().find((row) => row.id === record.projectGroupId)
        return (
          !!folder &&
          !record.botOwner &&
          !record.isArchived &&
          !(
            group &&
            (isBotsProjectGroup(group) || (group.connectionId && group.connectionId !== connection))
          ) &&
          record.folderPath === folder.folderPath &&
          record.createdAt === owner.createdAt
        )
      }
      const meta = store.peekWorktreeMetaForHost(workspace.id, host)
      return (
        !!repo &&
        !record.orcadRetained &&
        record.path === repo.path &&
        record.addedAt === owner.createdAt &&
        !meta?.isArchived &&
        meta?.instanceId === instance
      )
    }
    requireThat(current(), 'denied')
    return {
      owner,
      isolated: { owner, workspace: workspace.id, instance },
      root: workspace.path,
      directory: workspace.path,
      workspace: workspace.id,
      instance,
      current,
      fingerprint: key('investment.ssh', owner, workspace.id, instance),
      projectName: repo?.displayName
    }
  }
  const root = 'folderPath' in source ? source.folderPath : source.path
  const rootPath = localBindingPath(root)
  const path = localBindingPath(workspace.path)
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
        path !== rootPath ||
        localBindingPath(current.folderPath) !== rootPath ||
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
        localBindingPath(current.path) !== rootPath ||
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
              localBindingPath(s.path) === rootPath &&
              !s.runtimeOwnerEnvironmentId &&
              s.setupState === 'ready'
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
  // Keep the registered spelling for existing chart, room and program keys.
  let directory = workspace.path
  if (process.platform === 'win32' && !privateWorkspace) {
    const registered = folder
      ? store.getFolderWorkspace(folder.id)?.folderPath
      : splitWorktreeIdForFilesystem(workspace.id)?.worktreePath
    if (registered && localBindingPath(registered) === path) {
      directory = registered
    }
  }
  const stamp = (value: string) =>
    key(
      'investment.source',
      owner.id,
      owner.createdAt,
      workspace.id,
      value,
      instance,
      folder?.createdAt
    )
  const fingerprint = stamp(path)
  const matchesSource = (saved: MarketReader['source']) => {
    if (!saved || saved.workspace !== workspace.id) {
      return false
    }
    if (saved.fingerprint === fingerprint) {
      return true
    }
    if (process.platform !== 'win32') {
      return false
    }
    // Old links hashed the exact launch spelling. Only try aliases of this checkout.
    const aliases = [workspace.path, directory, root].flatMap((raw) => [
      raw,
      raw.replaceAll('\\', '/'),
      raw.replaceAll('/', '\\')
    ])
    return [...new Set(aliases)].some(
      (alias) => localBindingPath(alias) === path && saved.fingerprint === stamp(alias)
    )
  }
  requireThat(
    !reader?.source || matchesSource(reader.source),
    'The linked project changed. Check the link in the bot sidebar.'
  )
  return {
    owner,
    isolated: privateWorkspace ? { owner, workspace: workspace.id, instance } : undefined,
    root,
    fingerprint,
    matchesSource,
    projectName: 'displayName' in owner ? owner.displayName : repo?.displayName,
    workspace: workspace.id,
    directory,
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
