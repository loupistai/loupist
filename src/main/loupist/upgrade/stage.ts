import { dirname, join } from 'node:path'
import { rmSync } from 'node:fs'
import { renameFileWithWindowsRetry } from '../../../shared/file-write/windows-retry-file-operations'
import { protectDatabaseParents, workingTree } from './work'
import {
  indexFile,
  scopeKey,
  profileKey,
  verify,
  upgradeDirectory
} from '../../../shared/loupist/upgrade/compatibility'
import {
  databases,
  stores as storeNames,
  databaseVersion,
  entry,
  list,
  metadata,
  profileIndex,
  type Inventory,
  type ProfilePlan
} from '../../../shared/loupist/upgrade/inventory'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { syncDirectoryDurablySync } from '../../filesystem/durable-file-write'
import { normalizeProfileIndex } from '../../orca-profiles/profile-index-schema'
import { createInitialProfileIndex } from '../../orca-profiles/profile-index-state'
import { upgradeCore, finalizeDocuments } from '../../persistence/profile-state/upgrade/adapter'
import { compose } from './plan'
import {
  atomic,
  clone,
  directory,
  hash,
  objectPath,
  pathFor,
  sealFile,
  sqlite,
  validateDatabase,
  type Change,
  type Image
} from './snapshot'

export type Addon = { addonPath: string; addonSha256: string }
export type Plan = Inventory & {
  id: string
  now: number
  recipe: string
  keys: string[]
  flat?: true
}

async function transform(
  work: ReturnType<typeof workingTree>,
  profile: ProfilePlan,
  now: number,
  addon?: Addon,
  approvePortfolios?: () => boolean
) {
  const { id, stores, json } = profile
  verify(
    typeof id === 'string' &&
      profileKey.test(id) &&
      profile.lens.every((s) => typeof s === 'string' && scopeKey.test(s))
  )
  const dir = directory(work.profileDir(id))
  for (const old of profile.legacy) {
    verify(typeof old === 'string' && /^aie(?:-asset-cache|-watchlists)?$/.test(old))
    const previous = join(dir, old)
    if (entry(previous, true)) {
      renameFileWithWindowsRetry(previous, join(dir, old.replace(/^aie/, 'loupist')))
    }
  }
  await protectDatabaseParents(dir)
  for (const kind of storeNames) {
    if (stores[kind] === 'recover') {
      const version = databaseVersion(join(dir, databases[kind][0]), kind)
      verify(typeof version === 'number')
      if (version === formats[kind]) {
        delete stores[kind]
      } else {
        stores[kind] = version
      }
    }
  }
  if (typeof stores.core === 'number') {
    if (json === 'orca-data.json') {
      clone(join(work.root, json), join(dir, 'orca-data.json'))
    }
    upgradeCore(dir, id, stores.core, now, !!json, profile.moving)
  }
  if (stores.knowledge !== undefined) {
    const { upgradeKnowledgeStage } = await import('../knowledge-upgrade')
    await upgradeKnowledgeStage(join(dir, databases.knowledge[0]), dir, addon, id)
  } else if (stores.investment !== undefined && !entry(join(dir, databases.knowledge[0]))) {
    const { assertNoOrphanJournals } = await import('../world/upgrade')
    assertNoOrphanJournals(dir)
  }
  if (
    stores.investment !== undefined ||
    stores.execution !== undefined ||
    stores.assetCache !== undefined
  ) {
    const { upgradeInvestment, upgradeExecution, upgradeAssetCache } = await import('./investment')
    if (stores.investment !== undefined) {
      const charts = join(dir, 'charts-v1.sqlite')
      const watch = join(dir, 'loupist-watchlists')
      const journals = list(join(dir, 'loupist'))
        .filter((name) => /^world-[a-f0-9]{64}$/.test(name))
        .map((name) => ({
          owner: name.slice(6),
          path: join(dir, 'loupist', name, 'changes.sqlite')
        }))
        .filter((item) => entry(item.path))
      upgradeInvestment(join(dir, databases.investment[0]), {
        approvePortfolios,
        charts: entry(charts) ? charts : undefined,
        watchlists: list(watch)
          .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
          .map((name) => join(watch, name)),
        journals
      })
    }
    if (stores.execution !== undefined) {
      upgradeExecution(join(dir, databases.execution[0]))
    }
    if (stores.assetCache !== undefined) {
      upgradeAssetCache(join(dir, databases.assetCache[0]))
    }
  }
}

async function derive(
  work: ReturnType<typeof workingTree>,
  root: string,
  profile: ProfilePlan,
  deletions: Set<string>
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
  const sources = discoverLensSources(knowledge, profile, source(databases.core[0]))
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

function upgradeIndex(root: string, stage: string, plan: Plan) {
  const primary = join(stage, indexFile)
  const previous =
    profileIndex(stage, metadata(join(root, upgradeDirectory, 'current.json'))).index ??
    createInitialProfileIndex(plan.now)
  const steps = compose<typeof previous>(Number(previous.schemaVersion), formats.index, [
    {
      from: 1,
      to: 2,
      apply: (index) => ({ ...index, schemaVersion: 2, generation: formats.generation })
    }
  ])
  const target: Record<string, unknown> = { ...steps.transform(previous), upgradeSession: plan.id }
  const normalized = normalizeProfileIndex(target)
  verify(
    normalized &&
      Array.isArray(target.profiles) &&
      normalized.profiles.length === target.profiles.length &&
      normalized.activeProfileId === target.activeProfileId
  )
  atomic(primary, target)
  atomic(`${primary}.bak`, target)
  return normalized
}

export async function prepare(
  root: string,
  scratch: string,
  stage: string,
  objects: string,
  plan: Plan,
  images: Image[],
  addon?: Addon,
  approvePortfolios?: (profile: string) => boolean
) {
  for (const dir of [scratch, stage]) {
    if (entry(dir, true)) {
      rmSync(dir, { recursive: true })
    }
    directory(dir)
  }
  const work = workingTree(scratch, plan.profiles)
  for (const image of images) {
    if (image.saved) {
      const source = objectPath(objects, image.key)
      const target = work.path(image.key)
      clone(source, target)
      if (image.journal) {
        clone(`${source}-journal`, `${target}-journal`)
        validateDatabase(target, true)
      }
    }
  }
  if (plan.keybindings) {
    clone(work.path('.orca/keybindings.json'), work.path('.loupist/keybindings.json'))
  }
  const index = upgradeIndex(root, scratch, plan)
  for (const profile of plan.profiles) {
    const owner = index.profiles.find((p) => p.id === profile.id)
    verify(owner)
    await transform(work, profile, plan.now, addon, () => approvePortfolios?.(owner.name) === true)
  }
  const moving = plan.profiles.filter((p) => p.moving)
  if (moving.length) {
    const { recoverPendingProfileProjectMoves } =
      await import('../../orca-profiles/project-transfer/profile-project-move-intent')
    directory(join(scratch, 'profiles'))
    for (const { id } of moving) {
      renameFileWithWindowsRetry(work.profileDir(id), join(scratch, 'profiles', id))
    }
    verify(recoverPendingProfileProjectMoves(scratch) > 0)
    for (const { id, stores } of moving) {
      if (stores.core !== undefined) {
        finalizeDocuments(join(scratch, 'profiles', id), id, plan.now)
      }
      renameFileWithWindowsRetry(join(scratch, 'profiles', id), work.profileDir(id))
    }
  }
  let rebuilt = 0
  const deletions = new Set<string>()
  for (const profile of plan.profiles) {
    rebuilt += await derive(work, root, profile, deletions)
  }
  const files = new Set(plan.keys)
  work.collect(files)
  const original = new Map(images.map((row) => [row.key, row]))
  const changes: Change[] = []
  for (const key of files) {
    pathFor(root, key)
    const path = work.path(key)
    if (sqlite(key) && entry(path)?.size) {
      validateDatabase(path, true)
    }
    const image = original.get(key) ?? { key, before: null, wal: null, saved: null }
    const after = hash(path)
    if (image.saved && !after) {
      verify(
        key.startsWith('profile-move-intents/') ||
          /^profiles\/[^/]+\/aie(?:-asset-cache|-watchlists)?\//.test(key) ||
          deletions.has(key)
      )
    }
    if (image.saved === after && !image.journal) {
      continue
    }
    if (after) {
      sealFile(path)
      renameFileWithWindowsRetry(path, objectPath(stage, key))
    }
    changes.push({ ...image, after })
  }
  syncDirectoryDurablySync(stage)
  changes.sort((a, b) => Number(b.key.startsWith(indexFile)) - Number(a.key.startsWith(indexFile)))
  return { changes, rebuilt }
}
