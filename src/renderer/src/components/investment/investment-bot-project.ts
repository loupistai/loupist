import { getWorktreeVisitTimestamp } from '@/lib/workspace/activation/worktree-visit-recency'
import { selectActiveTabBucket } from '@/store/slices/tabs/active-tab-selection'
import type { AppState } from '@/store/types'
import { useAppStoreFieldsWhen } from '@/store/use-app-store-keys'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import type { Project, ProjectHostSetup } from '../../../../shared/project/project-types'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'

const catalogFields = ['worktreesByRepo', 'folderWorkspaces', 'projectHostSetups'] as const
const projectFields = [
  ...catalogFields,
  'activeRepoId',
  'activeWorkspaceKey',
  'activeWorktreeId',
  'activeWorkspaceExecutionHostId',
  'lastVisitedAtByWorktreeId'
] as const

function ready(setup: ProjectHostSetup) {
  return (
    setup.hostId === 'local' &&
    !setup.connectionId &&
    !setup.runtimeOwnerEnvironmentId &&
    setup.setupState === 'ready'
  )
}

function localWorkspaces(
  state: Pick<AppState, (typeof catalogFields)[number]>,
  visit: (projectId: string, workspace: string) => void
) {
  for (const folder of selectFolderWorkspaces(state)) {
    if (
      folder.projectId &&
      !folder.botOwner &&
      !folder.isArchived &&
      !folder.connectionId &&
      (folder.executionHostId ?? 'local') === 'local'
    ) {
      visit(folder.projectId, folderWorkspaceKey(folder.id))
    }
  }
  const worktrees = selectWorktreesByRepo(state)
  for (const setup of state.projectHostSetups) {
    if (!ready(setup)) {
      continue
    }
    for (const tree of worktrees[setup.repoId] ?? []) {
      if (
        !tree.botOwner &&
        !tree.isArchived &&
        !tree.runtimeOwnerEnvironmentId &&
        (tree.hostId ?? 'local') === 'local'
      ) {
        visit(setup.projectId, tree.id)
      }
    }
  }
}

export function suggestedInvestmentProject(
  state: Pick<AppState, (typeof projectFields)[number]>,
  projects: readonly Project[]
): string | undefined {
  const local = (state.activeWorkspaceExecutionHostId ?? 'local') === 'local'
  const active = local ? selectActiveTabBucket(state) : null
  const recent = new Map<string, number>()
  localWorkspaces(state, (id, workspace) => {
    const at =
      workspace === active
        ? Infinity
        : (getWorktreeVisitTimestamp(state.lastVisitedAtByWorktreeId, {
            id: workspace,
            hostId: 'local'
          }) ?? 0)
    recent.set(id, Math.max(recent.get(id) ?? 0, at))
  })
  const configured = new Set<string>()
  for (const setup of state.projectHostSetups) {
    if (setup.hostId === 'local') {
      configured.add(setup.projectId)
    }
    if (ready(setup)) {
      const current = local && !active && setup.repoId === state.activeRepoId
      recent.set(setup.projectId, current ? Infinity : (recent.get(setup.projectId) ?? -1))
    }
  }
  const candidates = projects.filter(
    (project) => !project.cloudTarget && (recent.has(project.id) || !configured.has(project.id))
  )
  return candidates.sort(
    (a, b) => (recent.get(b.id) ?? -1) - (recent.get(a.id) ?? -1) || b.updatedAt - a.updatedAt
  )[0]?.id
}

export function useInvestmentBotProject(enabled: boolean, hostProjects: readonly Project[]) {
  return useAppStoreFieldsWhen(
    enabled,
    projectFields,
    (state) => suggestedInvestmentProject(state, hostProjects),
    undefined
  )
}

export function useProjectWorkspaceCount(projectId?: string) {
  return useAppStoreFieldsWhen(
    !!projectId,
    catalogFields,
    (state) => {
      const matches = new Set<string>()
      localWorkspaces(state, (id, workspace) => {
        if (id === projectId) {
          matches.add(workspace)
        }
      })
      return matches.size
    },
    0
  )
}

export function useInvestmentProjectWorkspace(projectId?: string) {
  return useAppStoreFieldsWhen(
    !!projectId,
    projectFields,
    (state) => {
      const active = selectActiveTabBucket(state)
      let selected: string | undefined
      let latest = -1
      localWorkspaces(state, (project, workspace) => {
        if (project !== projectId) {
          return
        }
        const time =
          active === workspace
            ? Infinity
            : (getWorktreeVisitTimestamp(state.lastVisitedAtByWorktreeId, {
                id: workspace,
                hostId: 'local'
              }) ?? 0)
        if (time > latest) {
          selected = workspace
          latest = time
        }
      })
      return selected
    },
    undefined
  )
}
