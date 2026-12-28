import { isKnowledgeProfileClaimed } from './knowledge-owner'
import { sqlitePath } from '../../filesystem/sqlite-path'
import { closeSync, lstatSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import {
  checkLedger,
  older,
  profileKey,
  scopeKey,
  upgradeDirectory,
  UpgradeError,
  verify
} from './compatibility'
import { databaseHeader, databases, stores } from './inventory-checks'
import formats from './formats.json'

import { entry, list, metadata, populated, profileIndex } from './paths'
export { entry, list, metadata, profileIndex } from './paths'

export { databases, stores } from './inventory-checks'
type Store = keyof typeof databases

export function requireOfflineKnowledge(path: string) {
  const profile = statSync(dirname(dirname(path)), { bigint: true, throwIfNoEntry: false })
  verify(!profile || !isKnowledgeProfileClaimed(profile))
}

// A clean header needs no SQLite handle. A committed WAL can supersede page one.
export function databaseVersion(path: string, kind: Store) {
  if (kind === 'knowledge') {
    requireOfflineKnowledge(path)
  }
  const file = entry(path)
  const wal = entry(`${path}-wal`)
  const shm = entry(`${path}-shm`)
  const journal = entry(`${path}-journal`)
  if (!file) {
    verify(!wal && !shm && !journal?.size)
    return
  }
  if (journal?.size) {
    verify(file.size && !wal?.size)
    return 'recover'
  }
  let version: number
  let application: number
  if (wal?.size) {
    const sqlite = process.getBuiltinModule('node:sqlite')
    if (!sqlite) {
      throw new UpgradeError('upgrade_required')
    }
    const db = new sqlite.DatabaseSync(sqlitePath(path), { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; BEGIN')
      version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
      application = Number(db.prepare('PRAGMA application_id').get()?.application_id)
    } finally {
      db.close()
    }
  } else if (file.size === 0) {
    application = version = 0
  } else {
    const header = Buffer.alloc(100)
    const fd = openSync(path, 'r')
    try {
      const parsed = databaseHeader(header, readSync(fd, header, 0, 100, 0))
      version = parsed.version
      application = parsed.application
    } finally {
      closeSync(fd)
    }
  }
  older(version, formats[kind], kind === 'knowledge' ? 1 : 0)
  verify(application === databases[kind][1] || (application === 0 && version === 0))
  return version
}

export type ProfilePlan = {
  id: string
  createdAt: number
  stores: Partial<Record<Store, number | 'recover'>>
  lens: string[]
  legacy: string[]
  json?: string
  moving?: boolean
}
export type Inventory = {
  profiles: ProfilePlan[]
  changed: boolean
  knowledge: boolean
  keybindings: boolean
}

function inspect(root: string): Inventory {
  const control = join(root, upgradeDirectory)
  entry(control, true)
  if (entry(join(control, 'active.json'))) {
    throw new UpgradeError('upgrade_in_progress')
  }
  const ledger = metadata(join(control, 'current.json'))
  if (ledger) {
    checkLedger(ledger)
    const folder = join(control, 'sessions')
    verify(entry(folder, true) && entry(join(folder, String(ledger.session)), true))
    const receipt = metadata(join(folder, String(ledger.session), 'complete.json'))
    verify(receipt && receipt.id === ledger.session && receipt.planDigest === ledger.planDigest)
  }
  const { index, repair } = profileIndex(root, ledger)
  let changed = repair
  verify(!ledger || index)
  const ids = new Map<string, number>()
  if (index) {
    verify(Array.isArray(index.profiles))
    for (const profile of index.profiles) {
      verify(
        profile &&
          typeof profile.id === 'string' &&
          profileKey.test(profile.id) &&
          !ids.has(profile.id) &&
          Number.isSafeInteger(profile.createdAt)
      )
      ids.set(profile.id, profile.createdAt)
    }
    verify(typeof index.activeProfileId === 'string' && ids.has(index.activeProfileId))
  } else if (entry(join(root, 'orca-data.json'))) {
    ids.set('local-default', 0)
    changed = true
  }
  const keybindings = !!(
    !ledger &&
    index?.schemaVersion === 1 &&
    resolve(root) !== resolve(homedir()) &&
    entry(join(root, '.orca'), true) &&
    entry(join(root, '.orca', 'keybindings.json')) &&
    !(entry(join(root, '.loupist'), true) && entry(join(root, '.loupist', 'keybindings.json')))
  )
  const profiles: ProfilePlan[] = []
  let knowledge = false
  const profilesDir = join(root, 'profiles')
  for (const id of list(profilesDir)) {
    if (!ids.has(id) && profileKey.test(id)) {
      const dir = join(profilesDir, id)
      if (
        entry(dir, true) &&
        ['profile-state.db', 'orca-data.json', 'loupist.sqlite', 'loupist'].some((name) =>
          lstatSync(join(dir, name), { throwIfNoEntry: false })
        )
      ) {
        verify(index)
      }
    }
  }
  const moving = new Set<string>()

  for (const name of list(join(root, 'profile-move-intents'))) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) {
      continue
    }
    const move = metadata(join(root, 'profile-move-intents', name))
    for (const id of [move?.sourceProfileId, move?.targetProfileId]) {
      verify(typeof id === 'string' && ids.has(id))
      moving.add(id)
    }
  }
  for (const [id, createdAt] of ids) {
    const dir = join(profilesDir, id)
    entry(dir, true)
    requireOfflineKnowledge(join(dir, databases.knowledge[0]))
    const plan: ProfilePlan = { id, createdAt, stores: {}, lens: [], legacy: [] }
    const privateDirs = ['loupist', 'loupist-asset-cache', 'loupist-watchlists']
    for (const folder of privateDirs) {
      const current = entry(join(dir, folder), true)
      const previous = folder.replace('loupist', 'aie')
      if (populated(join(dir, previous))) {
        verify(!current || !populated(join(dir, folder)))
        plan.legacy.push(previous)
      }
    }
    const source = (name: string) => {
      const old = name.replace(/^loupist/, 'aie')
      return join(dir, plan.legacy.includes(old.split('/')[0]) ? old : name)
    }
    const versions: ProfilePlan['stores'] = {}
    for (const kind of stores) {
      const version = databaseVersion(source(databases[kind][0]), kind)
      if (version === undefined) {
        continue
      }
      versions[kind] = version
      if (kind === 'knowledge') {
        knowledge = true
      }
      if (version === 'recover' || version < formats[kind]) {
        plan.stores[kind] = version
      }
    }
    if (versions.core === undefined) {
      const files = list(dir)
      const json = entry(join(dir, 'orca-data.json'))
        ? `profiles/${id}/orca-data.json`
        : id === 'local-default' && entry(join(root, 'orca-data.json'))
          ? 'orca-data.json'
          : undefined
      if (
        json &&
        !files.some((name) =>
          /^profile-state\.db\.(?:authority|backup\.|pre-migration)|^orca-data\.json\.sqlite-export\./.test(
            name
          )
        )
      ) {
        plan.json = json
        plan.stores.core = 0
      }
    }
    if (
      versions.investment === undefined &&
      (versions.knowledge !== undefined ||
        entry(join(dir, 'charts-v1.sqlite')) ||
        list(source('loupist-watchlists')).some((name) => /^[a-f0-9]{64}\.json$/.test(name)) ||
        list(source('loupist')).some((name) => /^world-[a-f0-9]{64}$/.test(name)))
    ) {
      plan.stores.investment = 0
    }
    const libraries = source('loupist/lens')
    for (const scope of list(libraries)) {
      if (!scopeKey.test(scope)) {
        continue
      }
      const library = join(libraries, scope)
      entry(library, true)
      const manifest = metadata(join(library, 'manifest.json'))
      if (
        !manifest &&
        !entry(join(library, '.transaction.json')) &&
        !populated(join(library, 'pages')) &&
        !populated(join(library, 'meta'))
      ) {
        continue
      }
      if (!manifest) {
        plan.lens.push(scope)
        continue
      }
      const match = /^loupist\.lens\.v(\d+)$/.exec(String(manifest.format))
      verify(match)
      if (older(Number(match[1]), formats.lens)) {
        plan.lens.push(scope)
      } else {
        verify(
          !older(manifest.generation, formats.generation) &&
            !older(manifest.minReader, formats.lens)
        )
      }
    }
    if (plan.lens.length && versions.investment === undefined) {
      plan.stores.investment = 0
    }
    const dirty = !!(plan.legacy.length || plan.lens.length || Object.keys(plan.stores).length)
    if (moving.has(id)) {
      verify(versions.core === 'recover' || (versions.core !== undefined && versions.core > 0))
      plan.moving = true
    }
    if (dirty || plan.moving) {
      profiles.push(plan)
    }
    changed ||= dirty
  }
  return { profiles, changed, knowledge, keybindings }
}

export function inventory(root: string): Inventory {
  try {
    return inspect(root)
  } catch (error) {
    if (error instanceof UpgradeError) {
      throw error
    }
    throw new UpgradeError('recovery_required')
  }
}

export function requireCurrentRoot(root: string): void {
  if (inventory(root).changed) {
    throw new UpgradeError('upgrade_required')
  }
}
