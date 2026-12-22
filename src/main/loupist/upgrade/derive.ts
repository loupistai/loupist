import { dirname, join } from 'node:path'
import { scopeKey, verify } from '../../../shared/loupist/upgrade/compatibility'
import {
  databases,
  entry,
  metadata,
  type ProfilePlan
} from '../../../shared/loupist/upgrade/inventory'
import formats from '../../../shared/loupist/upgrade/formats.json'
import type { Catalog } from './project-catalog'
import type { workingTree } from './work'

export async function deriveProfile(
  work: ReturnType<typeof workingTree>,
  root: string,
  profile: ProfilePlan,
  deletions: Set<string>,
  previousCharts?: ReadonlyMap<string, string>,
  approveCharts?: (path: string) => boolean
) {
  const dir = work.profileDir(profile.id)
  const live = join(root, 'profiles', profile.id)
  const installation =
    profile.stores.investment !== undefined &&
    profile.stores.investment !== 5 &&
    metadata(join(work.root, 'host-installation.json'))?.installationId
  if (typeof installation !== 'string' || !installation) {
    return derive(work, root, profile, deletions, [])
  }
  const { projectCatalog } = await import('./project-catalog')
  const catalog = await projectCatalog(root, live, profile, join(dir, 'profile-state.db'))
  const rebuilt = await derive(work, root, profile, deletions, catalog)
  if (catalog.length) {
    const { attachProjectData } = await import('./project-ownership')
    attachProjectData(
      dir,
      profile,
      installation,
      catalog,
      (scope) => {
        const staged = dirname(
          work.path(`profiles/${profile.id}/loupist/lens/${scope}/manifest.json`)
        )
        if (entry(staged, true)) {
          return staged
        }
        const path = join(live, 'loupist', 'lens', scope)
        entry(path, true)
        return path
      },
      previousCharts,
      approveCharts
    )
  }
  return rebuilt
}

async function derive(
  work: ReturnType<typeof workingTree>,
  root: string,
  profile: ProfilePlan,
  deletions: Set<string>,
  catalog: Catalog
) {
  if (!profile.lens.length && profile.stores.knowledge === undefined) {
    return 0
  }
  const { discoverLensSources, upgradeLens } = await import('../lens-wiki/upgrade')
  const base = join('profiles', profile.id)
  const dir = work.profileDir(profile.id)
  const source = (name: string) =>
    entry(join(dir, name)) ? join(dir, name) : join(root, base, name)
  const knowledge = source(databases.knowledge[0])
  const sources = discoverLensSources(
    knowledge,
    profile,
    source(databases.core[0]),
    catalog.map((c) => c.owner)
  )
  const scopes = new Set(profile.lens)
  if (profile.stores.knowledge !== undefined) {
    for (const scope of sources.keys()) {
      verify(scopeKey.test(scope))
      if (!entry(join(root, base, 'loupist', 'lens', scope), true)) {
        scopes.add(scope)
      }
    }
  }
  let rebuilt = 0
  for (const scope of scopes) {
    const prefix = `profiles/${profile.id}/loupist/lens/${scope}/`
    const target = dirname(work.path(`${prefix}manifest.json`))
    const deleted = new Set<string>()
    if (
      upgradeLens(
        target,
        formats.generation,
        entry(knowledge) ? knowledge : undefined,
        sources.get(scope),
        { scope, deleted }
      ).rebuilt
    ) {
      rebuilt++
    }
    for (const file of deleted) {
      deletions.add(prefix + file)
    }
  }
  return rebuilt
}
