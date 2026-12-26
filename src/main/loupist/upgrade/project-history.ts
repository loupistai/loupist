import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { entry, list, metadata, type ProfilePlan } from '../../../shared/loupist/upgrade/inventory'
import { sessionKey, upgradeDirectory, verify } from '../../../shared/loupist/upgrade/compatibility'
import Database from '../../sqlite/sync-database'
import { PROFILE_STATE_DATABASE_SCHEMA_VERSION } from '../../persistence/profile-state/database/profile-state-database-schema'
import { verifyProfileStateSchema } from '../../persistence/profile-state/database/profile-state-database-validation'
import { readProfileStateDomainsWithRevisionFromDatabase } from '../../persistence/profile-state/documents/profile-state-domain-reader'
import { readVerified, planSchema, manifestSchema } from './plan'
import { checkedPath, hash, objectPath, pathFor } from './snapshot'
import { readJson } from '../persisted-json'

export function historicalCatalogs(root: string, profile: ProfilePlan) {
  const control = join(root, upgradeDirectory)
  const paths: { path: string; db: boolean; time: number }[] = []
  for (const id of list(join(control, 'backups'))) {
    if (!sessionKey.test(id)) {
      continue
    }
    try {
      const complete = metadata(checkedPath(control, `sessions/${id}/complete.json`))
      if (complete?.id !== id || typeof complete.planDigest !== 'string') {
        continue
      }
      const plan = readVerified(
        planSchema,
        join(control, 'sessions', id, 'plan.json'),
        complete.planDigest
      )
      const previous = plan.profiles.find(
        (p) => p.id === profile.id && p.createdAt === profile.createdAt
      )
      if (plan.id !== id || !previous) {
        continue
      }
      const manifest = checkedPath(control, `backups/${id}/manifest.json`)
      verify(entry(manifest))
      const images = readJson(manifestSchema, readFileSync(manifest))
      const objects = join(control, 'backups', id, 'objects')
      verify(entry(objects, true))
      for (const key of [
        `profiles/${profile.id}/profile-state.db`,
        `profiles/${profile.id}/orca-data.json`,
        ...(profile.id === 'local-default' && previous.json === 'orca-data.json'
          ? ['orca-data.json']
          : [])
      ]) {
        if (!key || !plan.keys.includes(key)) {
          continue
        }
        const image = images.find((item) => item.key === key)
        if (!image?.saved || image.journal) {
          continue
        }
        const path = plan.flat ? objectPath(objects, key) : pathFor(objects, key)
        if (hash(path) === image.saved) {
          paths.push({ path, db: key.endsWith('.db'), time: plan.now })
        }
      }
    } catch {
      // Only complete, verified snapshots can supply a former local registration.
    }
  }
  return paths.sort((a, b) => b.time - a.time)
}

export function readHistoricalDomains(path: string, profile: string, domains: string[]) {
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    const version = Number(db.pragma('user_version', { simple: true }))
    verify(version >= 1 && version <= PROFILE_STATE_DATABASE_SCHEMA_VERSION)
    verify(db.pragma('quick_check', { simple: true }) === 'ok')
    verifyProfileStateSchema(db, profile, version)
    const result = readProfileStateDomainsWithRevisionFromDatabase(db, domains)
    verify(result.kind === 'values')
    return Object.fromEntries(result.values)
  } finally {
    db.close()
  }
}
