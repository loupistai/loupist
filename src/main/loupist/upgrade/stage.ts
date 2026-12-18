import { join } from 'node:path'
import { renameSync, rmSync } from 'node:fs'
import {
  indexFile,
  scopeKey,
  profileKey,
  verify,
  upgradeDirectory
} from '../../../shared/loupist/upgrade/compatibility'
import {
  databases,
  entry,
  list,
  metadata,
  profileIndex,
  type Inventory,
  type ProfilePlan
} from '../../../shared/loupist/upgrade/inventory'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { normalizeProfileIndex } from '../../orca-profiles/profile-index-schema'
import { createInitialProfileIndex } from '../../orca-profiles/profile-index-state'
import { upgradeCore, finalizeDocuments } from '../../persistence/profile-state/upgrade/adapter'
import { compose, tree } from './plan'
import {
  atomic,
  clone,
  directory,
  hash,
  pathFor,
  sealFile,
  sqlite,
  validateDatabase,
  type Change,
  type Image
} from './snapshot'

export type Addon = { addonPath: string; addonSha256: string }
export type Plan = Inventory & { id: string; now: number; recipe: string; keys: string[] }

async function transform(
  stage: string,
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
  const dir = directory(join(stage, 'profiles', id))
  for (const old of profile.legacy) {
    verify(typeof old === 'string' && /^aie(?:-asset-cache|-watchlists)?$/.test(old))
    const previous = join(dir, old)
    if (entry(previous, true)) {
      renameSync(previous, join(dir, old.replace(/^aie/, 'loupist')))
    }
  }
  if (stores.core !== undefined) {
    if (json === 'orca-data.json') {
      clone(join(stage, json), join(dir, 'orca-data.json'))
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

async function derive(stage: string, root: string, profile: ProfilePlan) {
  if (!profile.lens.length && profile.stores.knowledge === undefined) {
    return 0
  }
  const { discoverLensSources, upgradeLens } = await import('../lens-wiki/upgrade')
  const base = join('profiles', profile.id)
  const dir = join(stage, base)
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
    const target = join(dir, 'loupist', 'lens', scope)
    if (
      upgradeLens(
        target,
        formats.generation,
        entry(knowledge) ? knowledge : undefined,
        sources.get(scope)
      ).rebuilt
    ) {
      rebuilt++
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
  session: string,
  objects: string,
  plan: Plan,
  images: Image[],
  addon?: Addon,
  approvePortfolios?: (profile: string) => boolean
) {
  const stage = join(session, 'stage')

  if (entry(stage, true)) {
    rmSync(stage, { recursive: true })
  }
  directory(stage)
  for (const image of images) {
    if (image.saved) {
      clone(pathFor(objects, image.key), pathFor(stage, image.key))
    }
  }
  if (plan.keybindings) {
    clone(pathFor(stage, '.orca/keybindings.json'), pathFor(stage, '.loupist/keybindings.json'))
  }
  const index = upgradeIndex(root, stage, plan)
  for (const profile of plan.profiles) {
    const owner = index.profiles.find((p) => p.id === profile.id)
    verify(owner)
    await transform(stage, profile, plan.now, addon, () => approvePortfolios?.(owner.name) === true)
  }
  const moving = plan.profiles.filter((p) => p.moving)
  if (moving.length) {
    const { recoverPendingProfileProjectMoves } =
      await import('../../orca-profiles/project-transfer/profile-project-move-intent')
    verify(recoverPendingProfileProjectMoves(stage) > 0)
    for (const { id, stores } of moving) {
      if (stores.core !== undefined) {
        finalizeDocuments(join(stage, 'profiles', id), id, plan.now)
      }
    }
  }
  let rebuilt = 0
  for (const profile of plan.profiles) {
    rebuilt += await derive(stage, root, profile)
  }
  const files = new Set(plan.keys)
  tree(stage, 'profiles', files)
  const original = new Map(images.map((row) => [row.key, row]))
  const changes: Change[] = []
  for (const key of files) {
    const path = pathFor(stage, key)
    if (sqlite(key) && entry(path)?.size) {
      validateDatabase(path, true)
    }
    const image = original.get(key) ?? { key, before: null, wal: null, saved: null }
    const after = hash(path)
    if (image.saved && !after) {
      verify(
        key.startsWith('profile-move-intents/') ||
          /^profiles\/[^/]+\/aie(?:-asset-cache|-watchlists)?\//.test(key) ||
          (key.includes('/loupist/lens/') && key.endsWith('/.transaction.json'))
      )
    }
    if (image.saved === after) {
      continue
    }
    if (after) {
      sealFile(path)
    }
    changes.push({ ...image, after })
  }
  changes.sort((a, b) => Number(b.key.startsWith(indexFile)) - Number(a.key.startsWith(indexFile)))
  return { changes, rebuilt }
}
