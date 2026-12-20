import { useMemo } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useAllWorktrees } from '@/store/slices/worktrees/listing/use-worktree-catalog'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import {
  getRepoExecutionHostId,
  isRepoOnCatalogHost,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'

export type ResearchWorkspace = {
  id: string
  host: ExecutionHostId
  instance?: string
  projectId?: string
  name: string
  project?: string
  path: string
  detail?: string
  readable: boolean
  lastActive: number
}

export function useResearchWorkspaces(assignedId?: string): ResearchWorkspace[] {
  const trees = useAllWorktrees()
  const repos = useAppStoreKey('repos')
  const folders = useAppStoreKey('folderWorkspaces')
  const projects = useAppStoreKey('projects')
  const setups = useAppStoreKey('projectHostSetups')
  const groups = useAppStoreKey('projectGroups')

  return useMemo(() => {
    const spaces: ResearchWorkspace[] = []
    const projectMap = new Map(projects.map((p) => [p.id, p]))
    // The workspace catalog includes bot homes. The project group catalog excludes their private group.
    const listedGroups = new Set(
      groups.map((g) => JSON.stringify([getRepoExecutionHostId(g), g.id]))
    )
    const byRepo = new Map(
      repos.map((repo) => [JSON.stringify([getRepoExecutionHostId(repo), repo.id]), repo])
    )
    const bySetup = new Map(setups.map((s) => [JSON.stringify([s.hostId, s.repoId]), s]))
    for (const tree of trees) {
      if (tree.isArchived || (tree.botOwner && !tree.botOwner.released)) {
        continue
      }
      const host = tree.hostId ?? 'local'
      const key = JSON.stringify([host, tree.repoId])
      const repo = byRepo.get(key)
      if (!repo || (repo.hiddenAt && assignedId !== tree.id) || repo.orcadRetained) {
        continue
      }
      const setup = bySetup.get(key)
      const projectId = tree.projectId ?? setup?.projectId
      const project = projectId ? projectMap.get(projectId) : undefined
      spaces.push({
        id: tree.id,
        path: tree.path,
        instance: tree.instanceId,
        host,
        projectId,
        name: tree.displayName || repo.displayName,
        project: project?.displayName ?? repo.displayName,
        lastActive: tree.lastActivityAt,
        readable:
          host === 'local' &&
          isRepoOnCatalogHost(repo) &&
          !project?.cloudTarget &&
          (!setup ||
            (setup.setupState === 'ready' &&
              !setup.runtimeOwnerEnvironmentId &&
              setup.path === repo.path))
      })
    }
    for (const folder of folders) {
      const host = getRepoExecutionHostId(folder)
      if (
        folder.botOwner ||
        folder.isArchived ||
        folder.orcadRetained ||
        !listedGroups.has(JSON.stringify([host, folder.projectGroupId]))
      ) {
        continue
      }
      const project = folder.projectId ? projectMap.get(folder.projectId) : undefined
      spaces.push({
        id: folderWorkspaceKey(folder.id),
        path: folder.folderPath,
        host,
        projectId: folder.projectId,
        name: folder.name,
        project: project?.displayName,
        readable: host === 'local' && isRepoOnCatalogHost(folder) && !project?.cloudTarget,
        lastActive: folder.lastActivityAt
      })
    }
    const names = new Map<string, ResearchWorkspace[]>()
    for (const space of spaces) {
      const group = names.get(space.name)
      if (group) {
        group.push(space)
      } else {
        names.set(space.name, [space])
      }
    }
    for (const group of names.values()) {
      if (group.length < 2) {
        continue
      }
      const unique = new Set(group.map((s) => s.project)).size === group.length
      for (const space of group) {
        space.detail = unique && space.project ? space.project : space.path
      }
    }
    return spaces.sort((a, b) => b.lastActive - a.lastActive)
  }, [trees, repos, folders, projects, setups, groups, assignedId])
}
