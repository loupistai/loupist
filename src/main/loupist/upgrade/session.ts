import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { realpathSync, rmSync } from 'node:fs'
import {
  sessionKey,
  checkLedger,
  older,
  upgradeDirectory,
  verify,
  UpgradeError
} from '../../../shared/loupist/upgrade/compatibility'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { entry, inventory, metadata } from '../../../shared/loupist/upgrade/inventory'
import { acquireProfileStateMaintenance } from '../../persistence/profile-state/access/profile-state-access'
import { digest, recipe, resources, readVerified } from './plan'
import {
  atomic,
  backup,
  directory,
  hash,
  identify,
  pathFor,
  objectPath,
  reserveSpace,
  secureDirectory,
  retain,
  type Change,
  type Image
} from './snapshot'
import { remove, replace, protectNewStore, protectStoreFile, verifyPublished } from './publish'
import { prepare, type Addon, type Plan } from './stage'

export type Phase =
  | 'snapshot'
  | 'sealed'
  | 'converted'
  | 'publishing'
  | 'replaced'
  | 'committed'
  | 'restoring'
type Fence = {
  id: string
  planDigest: string
  protocol: number
  seal?: string
  publication?: string
  restoring?: boolean
  touched?: number
}
export type MaintenanceOptions = {
  addon?: Addon
  rollback?: boolean
  cancelled?: () => boolean
  approveCharts?: (profile: string, path: string) => boolean
  approvePortfolios?: (profile: string) => boolean
  progress?: (phase: Phase, completed: number, total: number) => void
  check?: () => void
}
type Publication = { changes: Change[]; rebuilt: number }

export async function maintainRoot(requested: string, options: MaintenanceOptions = {}) {
  const root = realpathSync(requested)
  const maintenance = acquireProfileStateMaintenance(root)
  const check = () => {
    maintenance.assertActive()
    verify(root === realpathSync(requested))
    options.check?.()
  }
  try {
    check()
    const control = join(root, upgradeDirectory)
    entry(control, true)
    const active = join(control, 'active.json')
    const current = join(control, 'current.json')
    const committed = metadata(current)
    if (committed) {
      checkLedger(committed)
    }
    const prior = metadata(active)
    let plan: Plan
    let fence: Fence
    if (prior) {
      verify(
        typeof prior.id === 'string' &&
          sessionKey.test(prior.id) &&
          typeof prior.planDigest === 'string'
      )
      verify(!older(prior.protocol, formats.protocol))
      fence = { id: prior.id, planDigest: prior.planDigest, protocol: formats.protocol }
      for (const field of ['seal', 'publication'] as const) {
        if (prior[field] !== undefined) {
          verify(typeof prior[field] === 'string')
          fence[field] = prior[field]
        }
      }
      fence.restoring = prior.restoring === true
      if (prior.touched !== undefined) {
        verify(
          typeof prior.touched === 'number' &&
            Number.isSafeInteger(prior.touched) &&
            prior.touched >= 0 &&
            fence.publication
        )
        fence.touched = prior.touched
      }
      verify(
        entry(join(control, 'sessions'), true) && entry(join(control, 'sessions', fence.id), true)
      )
      plan = readVerified(join(control, 'sessions', fence.id, 'plan.json'), fence.planDigest)
      verify(plan.id === fence.id && (!fence.publication || fence.seal))
      verify(!fence.restoring || fence.publication)
      await secureDirectory(control)
    } else {
      const inputs = inventory(root)
      if (!inputs.changed || options.rollback) {
        return { snapshots: 0, writes: 0, rebuilt: 0 }
      }
      const keys = resources(root, inputs)
      reserveSpace(root, keys)
      plan = { ...inputs, keys, recipe, flat: true, id: randomUUID(), now: Date.now() }
      await secureDirectory(control)
      const folder = directory(join(directory(join(control, 'sessions')), plan.id))
      atomic(join(folder, 'plan.json'), plan)
      fence = { id: plan.id, planDigest: digest(JSON.stringify(plan)), protocol: formats.protocol }
      check()
      atomic(active, fence)
    }
    const session = join(control, 'sessions', plan.id)
    const stage = join(session, 'stage')
    const recovery = directory(join(directory(join(control, 'backups')), plan.id))
    const objects = join(recovery, 'objects')
    const savedPath = (key: string) =>
      plan.flat ? objectPath(objects, key) : pathFor(objects, key)
    const work = join(control, `w${plan.id.slice(0, 6)}`)
    const manifest = join(recovery, 'manifest.json')
    const publication = join(session, 'publication.json')
    const progress = (phase: Phase, completed = 0, total = plan.keys.length) => {
      check()
      options.progress?.(phase, completed, total)
    }
    function finish(committed: boolean) {
      check()
      if (committed) {
        atomic(join(session, 'complete.json'), { id: plan.id, planDigest: fence.planDigest })
      }
      remove(active)
      try {
        rmSync(work, { recursive: true, force: true })
        rmSync(stage, { recursive: true, force: true })
        if (committed) {
          retain(control, plan.id)
        } else {
          rmSync(recovery, { recursive: true })
          rmSync(session, { recursive: true })
        }
      } catch {
        // Failure to prune must not undo a published generation.
      }
    }
    if (metadata(current)?.session === plan.id) {
      verify(fence.publication && metadata(current)?.planDigest === fence.planDigest)
      const { changes } = readVerified<Publication>(publication, fence.publication)
      verifyPublished(root, changes)
      finish(true)
      return { snapshots: 0, writes: 0, rebuilt: 0 }
    }
    if ((options.rollback || plan.recipe !== recipe) && !fence.publication) {
      finish(false)
      return { snapshots: 0, writes: 0, rebuilt: 0 }
    }
    if (plan.knowledge && !options.rollback && !fence.restoring && plan.recipe === recipe) {
      await (await import('../knowledge-upgrade')).verifyKnowledgeAddon(options.addon)
    }
    function cancelled() {
      if (!fence.publication && options.cancelled?.()) {
        finish(false)
        return true
      }
      return false
    }
    const snapshots = fence.seal ? 0 : 1
    if (!fence.seal) {
      verify(!fence.publication && !entry(publication))
      if (entry(objects, true)) {
        rmSync(objects, { recursive: true })
      }
      await secureDirectory(objects)
      const images: Image[] = []
      for (const key of plan.keys) {
        if (cancelled()) {
          return { snapshots: 0, writes: 0, rebuilt: 0, cancelled: true }
        }
        progress('snapshot', images.length)
        images.push(await backup(root, objects, key))
      }
      atomic(manifest, images)
      fence.seal = digest(JSON.stringify(images))
      atomic(active, fence)
      progress('sealed', images.length)
    }
    verify(entry(objects, true))
    const images = readVerified<Image[]>(manifest, fence.seal)
    verify(images.length === plan.keys.length)
    for (const [i, image] of images.entries()) {
      pathFor(root, image.key)
      verify(image.key === plan.keys[i] && hash(savedPath(image.key)) === image.saved)
      if (image.journal) {
        verify(hash(`${savedPath(image.key)}-journal`) === image.journal)
      }
    }
    if (!fence.publication) {
      const outcome = await prepare(
        root,
        work,
        stage,
        objects,
        plan,
        images,
        options.addon,
        options.approvePortfolios,
        options.approveCharts
      )
      for (const image of images) {
        const live = identify(root, image.key)
        verify(
          live.before === image.before && live.wal === image.wal && live.journal === image.journal
        )
      }
      for (const change of outcome.changes) {
        if (change.before === null) {
          verify(!identify(root, change.key).before)
        }
      }
      if (cancelled()) {
        return { snapshots, writes: 0, rebuilt: 0, cancelled: true }
      }
      atomic(publication, outcome)
      fence.publication = digest(JSON.stringify(outcome))
      atomic(active, fence)
      progress('converted')
    }
    const { changes, rebuilt } = readVerified<Publication>(publication, fence.publication)
    verify((fence.touched ?? 0) <= changes.length)
    async function restore() {
      check()
      fence.restoring = true
      atomic(active, fence)
      let count = 0
      for (const change of changes.slice(0, fence.touched ?? 0).toReversed()) {
        progress('restoring', count++, changes.length)
        replace(root, savedPath(change.key), change, true, check)
        await protectStoreFile(root, change, true)
      }
      finish(false)
    }
    if (fence.restoring || options.rollback || plan.recipe !== recipe) {
      await restore()
      return { snapshots, writes: 0, rebuilt: 0 }
    }
    try {
      verify(entry(stage, true))
      for (const change of changes) {
        verify(hash(objectPath(stage, change.key)) === change.after)
      }
      progress('publishing', 0, changes.length)
      for (const [i, change] of changes.entries()) {
        await protectNewStore(root, change)
        replace(root, objectPath(stage, change.key), change, false, check, () => {
          if ((fence.touched ?? 0) <= i) {
            fence.touched = i + 1
            atomic(active, fence)
          }
        })
        await protectStoreFile(root, change, false)
        progress('replaced', i + 1, changes.length)
      }
      verifyPublished(root, changes)
      check()
      atomic(current, {
        generation: formats.generation,
        protocol: formats.protocol,
        minAppVersion: formats.minAppVersion,
        session: plan.id,
        planDigest: fence.planDigest
      })
    } catch (error) {
      if (metadata(current)?.session !== plan.id) {
        await restore()
      }
      throw error
    }
    progress('committed', changes.length, changes.length)
    finish(true)
    return { snapshots, writes: changes.length, rebuilt }
  } catch (error) {
    if (error instanceof UpgradeError) {
      throw error
    }
    throw new UpgradeError('recovery_required', { cause: error })
  } finally {
    maintenance.release()
  }
}
