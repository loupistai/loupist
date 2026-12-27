import { checkProfileIndexCopies } from '../../../orca-profiles/profile-index-reader'
import { readFile } from 'node:fs/promises'
import { strictLocalProfile } from '../../../startup/desktop-runtime-policy'
import { supportsProfileIndexVersion } from '../../../orca-profiles/profile-index-schema'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  getOrcaProfileDataFile,
  getOrcaProfileStateDatabaseFile
} from '../../../../shared/orca-profiles/profile-state-storage-paths'
import type { ProfileStateOfflineLocation } from './profile-state-offline-settings'
import { ProfileStateRecoveryCommandError } from '../../../../shared/orca-profiles/profile-state-recovery-command'
import { isPlainRecord } from '../../../../shared/validation/plain-record'

export function getActiveProfileStateLocation(
  userDataPath: string,
  selectedProfileId?: string
): ProfileStateOfflineLocation | undefined {
  const indexPath = join(userDataPath, 'orca-profile-index.json')
  const copies: unknown[] = []
  for (const candidate of [indexPath, `${indexPath}.bak`]) {
    try {
      copies.push(JSON.parse(readFileSync(candidate, 'utf-8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        copies.push(undefined)
        continue
      }
      if (strictLocalProfile() && !(error instanceof SyntaxError)) {
        throw error
      }
      copies.push(null)
    }
  }
  return resolveLocation(userDataPath, selectedProfileId, indexPath, copies)
}

export async function getActiveProfileStateLocationAsync(
  userDataPath: string,
  selectedProfileId?: string
): Promise<ProfileStateOfflineLocation | undefined> {
  const indexPath = join(userDataPath, 'orca-profile-index.json')
  const copies: unknown[] = []
  for (const candidate of [indexPath, `${indexPath}.bak`]) {
    try {
      copies.push(JSON.parse(await readFile(candidate, 'utf-8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        copies.push(undefined)
        continue
      }
      if (strictLocalProfile() && !(error instanceof SyntaxError)) {
        throw error
      }
      copies.push(null)
    }
  }
  return resolveLocation(userDataPath, selectedProfileId, indexPath, copies)
}

function resolveLocation(
  userDataPath: string,
  selectedProfileId: string | undefined,
  indexPath: string,
  copies: unknown[]
): ProfileStateOfflineLocation | undefined {
  if (strictLocalProfile()) {
    const admitted = checkProfileIndexCopies(indexPath, copies, undefined, true)
    if (admitted.index) {
      const selected = selectedProfileId ?? admitted.index.activeProfileId
      if (!admitted.index.profiles.some((profile) => profile.id === selected)) {
        throw new ProfileStateRecoveryCommandError(
          'runtime_error',
          'Selected profile is not in the active index.'
        )
      }
      return {
        dataFile: getOrcaProfileDataFile(selected, userDataPath),
        databaseFile: getOrcaProfileStateDatabaseFile(selected, userDataPath),
        profileId: selected
      }
    }
  }
  if (copies.every((copy) => copy === undefined)) {
    return undefined
  }
  for (const parsed of copies) {
    if (
      !supportsProfileIndexVersion(parsed) ||
      !isPlainRecord(parsed) ||
      !Array.isArray(parsed.profiles)
    ) {
      continue
    }
    const profileId = selectedProfileId ?? parsed.activeProfileId
    if (
      typeof profileId === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(profileId) &&
      parsed.profiles.some((profile) => isPlainRecord(profile) && profile.id === profileId)
    ) {
      return {
        dataFile: getOrcaProfileDataFile(profileId, userDataPath),
        databaseFile: getOrcaProfileStateDatabaseFile(profileId, userDataPath),
        profileId
      }
    }
    // Never resurrect a withdrawn profile from an older backup.
    break
  }
  throw new ProfileStateRecoveryCommandError(
    'runtime_error',
    `Could not resolve ${selectedProfileId ?? 'active'} profile from index ${indexPath}`
  )
}
