import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { entry, type ProfilePlan } from '../../../shared/loupist/upgrade/inventory'
import { verify } from '../../../shared/loupist/upgrade/compatibility'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { getRepoMainWorktreeId, splitWorktreeIdForFilesystem } from '../../../shared/worktree/id'
import { profileStateDatabaseBackups } from '../../persistence/profile-state/backup/profile-state-backup-path'
import { profileStatePreMigrationBackupPath } from '../../persistence/profile-state/backup/profile-state-pre-migration-backup'
import { readProfileStateDomains } from '../../persistence/profile-state/documents/profile-state-domain-reader'
import { profileStateJsonExportPaths } from '../../persistence/profile-state/legacy-json/profile-state-export-path'
import { localBindingPath } from '../investment-storage'
import type { Generation } from '../lens-wiki/source'
import { localDirectory, localPath, outsideBotHomes } from '../project-data'
import { sqliteSidecars } from '../sqlite-format'
import { historicalCatalogs, readHistoricalDomains } from './project-history'

type Row = Record<string, unknown>
type Registration = {
  owner: Generation
  root: string
  workspace: string
  directory: string
  instance?: string
  archived: boolean
}

const domains = [
  'projects',
  'repos',
  'projectHostSetups',
  'projectGroups',
  'bots',
  'folderWorkspaces',
  'worktreeMeta',
  'worktreeMetaByIdentity',
  'worktreeIdentityAliases'
]
function database(path: string, profile: string) {
  const result = readProfileStateDomains(path, profile, domains)
  verify(result.kind === 'values')
  return Object.fromEntries(result.values)
}

function registrations(state: Row, bots: string) {
  const row = z.record(z.string(), z.unknown())
  const rows = (domain: string) => z.array(row).parse(state[domain] ?? [])
  const local = (r: Row) =>
    !r.connectionId && !r.botOwner && (r.executionHostId ?? 'local') === 'local'
  const projects = new Map(
    rows('projects')
      .filter((p) => !p.cloudTarget)
      .map((p) => [p.id, p])
  )
  const groups = new Map(rows('projectGroups').map((g) => [g.id, g]))
  const homes = new Set(
    (Array.isArray(state.bots) ? state.bots : []).map(
      (b) => row.safeParse(b).data?.folderWorkspaceId
    )
  )
  const setups = rows('projectHostSetups').filter((s) => s.hostId === 'local')
  const result: Registration[] = []
  function add(
    id: unknown,
    createdAt: unknown,
    root: unknown,
    workspace: string,
    directory: unknown,
    instance?: unknown,
    archived = false
  ) {
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      typeof createdAt !== 'number' ||
      !Number.isSafeInteger(createdAt) ||
      typeof root !== 'string' ||
      !isAbsolute(root) ||
      typeof directory !== 'string' ||
      !isAbsolute(directory) ||
      (instance !== undefined && typeof instance !== 'string')
    ) {
      return
    }
    result.push({ owner: { id, createdAt }, root, workspace, directory, instance, archived })
  }
  for (const f of rows('folderWorkspaces')) {
    const group = groups.get(f.projectGroupId)
    if (
      !local(f) ||
      homes.has(f.id) ||
      typeof f.id !== 'string' ||
      group?.connectionId ||
      group?.parentPath === bots
    ) {
      continue
    }
    const owner = f.projectId
      ? projects.get(f.projectId)
      : { id: JSON.stringify(['folder', f.id]), createdAt: f.createdAt }
    add(
      owner?.id,
      owner?.createdAt,
      f.folderPath,
      folderWorkspaceKey(f.id),
      f.folderPath,
      undefined,
      Boolean(f.isArchived)
    )
  }
  const meta = z.record(z.string(), row).parse(state.worktreeMeta ?? {})
  const qualified = z.record(z.string(), row).parse(state.worktreeMetaByIdentity ?? {})
  const aliases = z
    .record(z.string(), z.array(z.string()))
    .parse(state.worktreeIdentityAliases ?? {})
  const prior = new Map<string, Row[]>()
  for (const [alias, ids] of Object.entries(aliases)) {
    if (!alias.startsWith('local|')) {
      continue
    }
    const [latest, ...others] = ids
      .filter((id) => qualified[id])
      .sort(
        (a, b) =>
          Number(qualified[b].lastActivityAt ?? 0) - Number(qualified[a].lastActivityAt ?? 0) ||
          b.localeCompare(a)
      )
    if (latest) {
      meta[alias.slice(6)] = qualified[latest]
      prior.set(
        alias.slice(6),
        others.map((id) => qualified[id])
      )
    }
  }
  const checkouts = new Map<string, string[]>()
  for (const workspace of Object.keys(meta)) {
    const parsed = splitWorktreeIdForFilesystem(workspace)
    if (parsed) {
      const ids = checkouts.get(parsed.repoId) ?? []
      ids.push(workspace)
      checkouts.set(parsed.repoId, ids)
    }
  }
  for (const repo of rows('repos')) {
    if (
      !local(repo) ||
      repo.orcadRetained ||
      typeof repo.path !== 'string' ||
      typeof repo.id !== 'string'
    ) {
      continue
    }
    const root = localBindingPath(repo.path)
    const attached = setups.filter((s) => s.repoId === repo.id)
    const ids = new Set(
      attached
        .filter(
          (s) =>
            typeof s.path === 'string' &&
            localBindingPath(s.path) === root &&
            s.setupState === 'ready' &&
            !s.runtimeOwnerEnvironmentId &&
            local(s)
        )
        .map((s) => s.projectId)
    )
    const owner = !attached.length
      ? { id: JSON.stringify(['repo', repo.id]), createdAt: repo.addedAt }
      : ids.size === 1
        ? projects.get([...ids][0])
        : undefined
    if (!owner) {
      continue
    }
    const main = getRepoMainWorktreeId({
      id: repo.id,
      path: repo.path,
      kind: repo.kind === 'folder' ? 'folder' : 'git',
      folderUpgradeGitRootPath:
        typeof repo.folderUpgradeGitRootPath === 'string'
          ? repo.folderUpgradeGitRootPath
          : undefined
    })
    for (const workspace of new Set([main, ...(checkouts.get(repo.id) ?? [])])) {
      const info = meta[workspace]
      if (info?.botOwner || (info?.hostId ?? 'local') !== 'local') {
        continue
      }
      const directory = splitWorktreeIdForFilesystem(workspace)?.worktreePath
      for (const path of new Set([directory, ...(workspace === main ? [repo.path] : [])])) {
        add(
          owner.id,
          owner.createdAt,
          repo.path,
          workspace,
          path,
          info?.instanceId,
          Boolean(info?.isArchived)
        )
        for (const old of prior.get(workspace) ?? []) {
          if (old.instanceId && !old.botOwner && (old.hostId ?? 'local') === 'local') {
            add(owner.id, owner.createdAt, repo.path, workspace, path, old.instanceId, true)
          }
        }
        if (info?.instanceId) {
          add(owner.id, owner.createdAt, repo.path, workspace, path, undefined, true)
        }
      }
    }
  }
  return result.sort((a, b) => Number(a.archived) - Number(b.archived))
}

export async function projectCatalog(
  root: string,
  dir: string,
  profile: ProfilePlan,
  core: string
) {
  const bots = join(root, 'bots')
  const canonicalBots = await localDirectory(bots).catch(() => bots)
  const saved = entry(core) ? registrations(database(core, profile.id), bots) : []
  const active = saved.filter((r) => !r.archived)
  const history = saved.filter((r) => r.archived)
  const json = join(dir, 'orca-data.json')
  const evidence = [
    ...profileStateDatabaseBackups(join(dir, 'profile-state.db')).map((b) => ({
      path: b.path,
      db: true
    })),
    { path: profileStatePreMigrationBackupPath(join(dir, 'profile-state.db')), db: true },
    ...profileStateJsonExportPaths(json).map((path) => ({ path, db: false })),
    { path: json, db: false },
    ...(profile.id === 'local-default' ? [{ path: join(root, 'orca-data.json'), db: false }] : []),
    ...historicalCatalogs(root, profile)
  ]
  for (const { path, db } of evidence) {
    try {
      if (!entry(path)) {
        continue
      }
      if (db && sqliteSidecars.some((suffix) => entry(path + suffix))) {
        continue
      }
      const state = db
        ? readHistoricalDomains(path, profile.id, domains)
        : z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, 'utf8')))
      history.push(...registrations(state, bots))
    } catch {
      // A damaged optional backup cannot establish ownership.
    }
  }
  const known = new Map<string, string>()
  async function canonical(path: string) {
    const normalized = localPath(path)
    const result = known.get(normalized) ?? (await localDirectory(path).catch(() => normalized))
    known.set(normalized, result)
    return result
  }
  const result: Catalog = []
  const roots = new Map<string, string>()
  for (const rows of [active, history]) {
    for (const registration of rows) {
      const live = rows === active
      const projectRoot = await canonical(registration.root)
      const cwd = await canonical(registration.directory)
      if (
        !outsideBotHomes(bots, registration.root, registration.directory) ||
        !outsideBotHomes(canonicalBots, projectRoot, cwd)
      ) {
        continue
      }
      const previous = roots.get(registration.owner.id)
      if (!live && previous && previous !== projectRoot) {
        continue
      }
      roots.set(registration.owner.id, projectRoot)
      result.push({ ...registration, projectRoot, cwd, live })
    }
  }
  return result
}

export type Catalog = (Registration & { projectRoot: string; cwd: string; live: boolean })[]
