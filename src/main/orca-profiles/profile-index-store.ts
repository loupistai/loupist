import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { writeRollingFileBackup } from '../filesystem/rolling-file-backup'
import {
  bestEffortFsyncDirectorySync,
  fsyncFileSync
} from '../../shared/secure-storage/secure-file'
import {
  DEFAULT_LOCAL_ORCA_PROFILE_ID,
  type CreateLocalOrcaProfileArgs,
  type CreateLocalOrcaProfileResult,
  type OrcaProfileIndex,
  type OrcaProfileListState
} from '../../shared/orca-profiles/orca-profiles'
import {
  getOrcaProfileDataFile,
  getOrcaProfileDirectory,
  getOrcaProfileIndexPath,
  getOrcaProfileStateDatabaseFile,
  hasOrcaProfileStateDatabase,
  getProfileUserDataPath
} from './profile-storage-paths'
import { copyLegacyStateToProfile } from './storage/profile-legacy-state-import'
import { supersedeCloudConnectAttempts } from './cloud-auth/profile-cloud-connect-attempts'
import { observeActiveTeamProfile } from './cloud-auth/active-team-capabilities'
import { profileStateJsonExportPaths } from '../persistence/profile-state/legacy-json/profile-state-export-path'
import { hasProfileStateAuthorityMarker } from '../persistence/profile-state/database/profile-state-authority-marker'
import { profileStateDatabaseBackups } from '../persistence/profile-state/backup/profile-state-backup-path'
import { strictLocalProfile } from '../startup/desktop-runtime-policy'
import {
  checkProfileIndexCopies,
  getOwnedState,
  recordIndexWrite,
  parseIndexCopy,
  readIndexSnapshot,
  type IndexSnapshot
} from './profile-index-reader'
import { normalizeProfileIndex, supportsProfileIndexVersion } from './profile-index-schema'

import {
  type ActiveOrcaProfileState,
  getActiveProfile,
  buildActiveOrcaProfileState,
  createInitialProfileIndex,
  createLocalProfile
} from './profile-index-state'
export type { ActiveOrcaProfileState } from './profile-index-state'

export {
  ownProfileIndexInThisProcess,
  releaseProfileIndexInThisProcess
} from './profile-index-reader'

function readIndexSnapshotSync(
  indexPath: string,
  expected?: OrcaProfileIndex | null,
  allowDamaged = false
): IndexSnapshot {
  const copies: unknown[] = []
  for (const file of [indexPath, `${indexPath}.bak`]) {
    try {
      copies.push(parseIndexCopy(readFileSync(file, 'utf8')))
    } catch (error) {
      if (strictLocalProfile() && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
      copies.push(undefined)
    }
  }
  return checkProfileIndexCopies(indexPath, copies, expected, allowDamaged)
}

/** Read-only connector previews must not initialize or repair a server profile. */
export async function readActiveProfileCloud(userDataPath: string) {
  if (!product.hostedServicesEnabled) {
    return undefined
  }
  const path = getOrcaProfileIndexPath(userDataPath)
  const ownedIndex = getOwnedState(path)?.index
  if (ownedIndex) {
    return getActiveProfile(ownedIndex).cloud
  }
  const read = (file: string) =>
    readFile(file, 'utf8')
      .then((json) => normalizeProfileIndex(JSON.parse(json)))
      .catch(() => null)
  const index = (await read(path)) ?? (await read(`${path}.bak`))
  return index ? getActiveProfile(index).cloud : undefined
}

export function readProfileIndex(indexPath: string): OrcaProfileIndex | null {
  const ownedState = getOwnedState(indexPath)
  if (!strictLocalProfile() && ownedState?.index) {
    return ownedState.index
  }
  const { index } = readIndexSnapshotSync(indexPath, ownedState?.index ?? undefined, !ownedState)
  if (ownedState && index) {
    ownedState.index = index
  }
  return index
}

function readExistingProfileIndex(indexPath: string): OrcaProfileIndex | null {
  const index = readProfileIndex(indexPath)
  if (!index && (existsSync(indexPath) || existsSync(`${indexPath}.bak`))) {
    throw new Error(`Could not read active profile index ${indexPath}`)
  }
  return index
}

export function writeProfileIndex(
  indexPath: string,
  index: OrcaProfileIndex,
  expected?: OrcaProfileIndex | null
): void {
  const ownedState = getOwnedState(indexPath)
  if (!supportsProfileIndexVersion(index)) {
    throw new Error('Invalid profile index version')
  }
  const { primary } = readIndexSnapshotSync(indexPath, ownedState?.index ?? expected)
  let rotated = false
  mkdirSync(dirname(indexPath), { recursive: true })
  // Never replace the recovery backup with a corrupt primary index.
  if (primary) {
    try {
      writeRollingFileBackup(indexPath, `${indexPath}.bak`)
      rotated = true
    } catch {
      // Backup failure must not block the primary write.
    }
  }
  const tmpPath = `${indexPath}.tmp`
  writeFileSync(tmpPath, JSON.stringify(index, null, 2), 'utf-8')
  fsyncFileSync(tmpPath)
  renameSync(tmpPath, indexPath)
  recordIndexWrite(indexPath, index, rotated)
  if (ownedState) {
    ownedState.index = index
  }
  const active = index.profiles.find((profile) => profile.id === index.activeProfileId)
  if (active) {
    observeActiveTeamProfile(dirname(indexPath), active)
  }
  bestEffortFsyncDirectorySync(dirname(indexPath))
}

export function loadOrCreateProfileIndex(userDataPath: string): OrcaProfileIndex {
  const indexPath = getOrcaProfileIndexPath(userDataPath)
  const index = readExistingProfileIndex(indexPath)
  if (index) {
    return index
  }
  const nextIndex = createInitialProfileIndex()
  writeProfileIndex(indexPath, nextIndex, null)
  return nextIndex
}

export async function ensureActiveOrcaProfileAsync(
  userDataPath = getProfileUserDataPath()
): Promise<ActiveOrcaProfileState> {
  const indexPath = getOrcaProfileIndexPath(userDataPath)
  const owner = getOwnedState(indexPath)
  const strict = strictLocalProfile()
  const snapshot = strict ? await readIndexSnapshot(indexPath) : undefined
  const index = snapshot?.index
  const primary = snapshot?.primary
  if (
    owner !== getOwnedState(indexPath) ||
    (strict && owner?.index && JSON.stringify(owner.index) !== JSON.stringify(index))
  ) {
    throw new Error('The profile index changed. Reopen Loupist before continuing.')
  }
  if (primary && owner?.ensuredProfileId === primary.activeProfileId) {
    return buildActiveOrcaProfileState(primary, getActiveProfile(primary), userDataPath)
  }
  // First use can publish an index or migrate legacy files. Recheck immediately before that work.
  return ensureActiveOrcaProfile(userDataPath, index)
}

export function ensureActiveOrcaProfile(
  userDataPath = getProfileUserDataPath(),
  expected?: OrcaProfileIndex | null
): ActiveOrcaProfileState {
  const indexPath = getOrcaProfileIndexPath(userDataPath)
  const ownedState = getOwnedState(indexPath)
  const previous = readExistingProfileIndex(indexPath)
  let index = previous
  if (expected !== undefined && JSON.stringify(expected) !== JSON.stringify(index)) {
    throw new Error('The profile index changed. Reopen Loupist before continuing.')
  }
  if (
    ownedState?.index &&
    ownedState.ensuredProfileId !== null &&
    ownedState.index.activeProfileId === ownedState.ensuredProfileId
  ) {
    const activeProfile = getActiveProfile(ownedState.index)
    if (activeProfile.id === ownedState.ensuredProfileId) {
      return buildActiveOrcaProfileState(ownedState.index, activeProfile, userDataPath)
    }
  }

  let shouldWriteIndex = !existsSync(indexPath)

  if (!index) {
    index = createInitialProfileIndex()
    shouldWriteIndex = true
  }

  const activeProfile = getActiveProfile(index)
  if (activeProfile.id !== index.activeProfileId) {
    index = { ...index, activeProfileId: activeProfile.id }
    shouldWriteIndex = true
  }

  const profileDirectory = getOrcaProfileDirectory(activeProfile.id, userDataPath)
  mkdirSync(profileDirectory, { recursive: true })
  const profileDatabaseFile = getOrcaProfileStateDatabaseFile(activeProfile.id, userDataPath)
  const profileDataFile = getOrcaProfileDataFile(activeProfile.id, userDataPath)
  let hasRetainedProfileStateAuthority = false
  try {
    hasRetainedProfileStateAuthority =
      hasProfileStateAuthorityMarker(profileDatabaseFile) ||
      profileStateJsonExportPaths(profileDataFile).length > 0 ||
      profileStateDatabaseBackups(profileDatabaseFile).length > 0
  } catch {
    // An unreadable profile directory must never trigger a fallback copy of legacy state.
    hasRetainedProfileStateAuthority = true
  }
  if (
    activeProfile.id === DEFAULT_LOCAL_ORCA_PROFILE_ID &&
    !hasOrcaProfileStateDatabase(activeProfile.id, userDataPath) &&
    !hasRetainedProfileStateAuthority
  ) {
    copyLegacyStateToProfile(userDataPath, activeProfile.id)
  }

  if (shouldWriteIndex) {
    writeProfileIndex(indexPath, index, previous)
  }

  if (ownedState) {
    ownedState.ensuredProfileId = activeProfile.id
  }

  return buildActiveOrcaProfileState(index, activeProfile, userDataPath)
}

export function getOrcaProfileListState(
  userDataPath = getProfileUserDataPath()
): OrcaProfileListState {
  const { index } = ensureActiveOrcaProfile(userDataPath)
  return {
    activeProfileId: index.activeProfileId,
    profiles: index.profiles
  }
}

export async function createLocalOrcaProfile(
  args: CreateLocalOrcaProfileArgs = {},
  userDataPath = getProfileUserDataPath(),
  initialize?: (profileId: string) => void | Promise<void>
): Promise<CreateLocalOrcaProfileResult> {
  const id = `local-${randomUUID()}`
  // Publish only initialized profiles, and read the latest index after the await.
  await initialize?.(id)
  const index = loadOrCreateProfileIndex(userDataPath)
  const profile = createLocalProfile(args)
  const nextIndex: OrcaProfileIndex = {
    ...index,
    profiles: [...index.profiles, profile]
  }
  mkdirSync(getOrcaProfileDirectory(profile.id, userDataPath), { recursive: true })
  writeProfileIndex(getOrcaProfileIndexPath(userDataPath), nextIndex, index)
  return {
    activeProfileId: nextIndex.activeProfileId,
    profiles: nextIndex.profiles,
    profile
  }
}

export function setActiveOrcaProfile(
  profileId: string,
  userDataPath = getProfileUserDataPath(),
  expected?: OrcaProfileListState
): OrcaProfileListState {
  const index = loadOrCreateProfileIndex(userDataPath)
  if (
    strictLocalProfile() &&
    expected &&
    (index.activeProfileId !== expected.activeProfileId ||
      JSON.stringify(index.profiles) !== JSON.stringify(expected.profiles))
  ) {
    throw new Error('The profile index changed. Reopen Loupist before continuing.')
  }
  const now = Date.now()
  let found = false
  const profiles = index.profiles.map((profile) => {
    if (profile.id !== profileId) {
      return profile
    }
    found = true
    return {
      ...profile,
      updatedAt: now,
      lastOpenedAt: now
    }
  })
  if (!found) {
    throw new Error('unknown_orca_profile')
  }
  const nextIndex: OrcaProfileIndex = {
    ...index,
    activeProfileId: profileId,
    profiles
  }
  mkdirSync(getOrcaProfileDirectory(profileId, userDataPath), { recursive: true })
  // A sign-in still in flight belongs to the profile being left.
  supersedeCloudConnectAttempts()
  writeProfileIndex(getOrcaProfileIndexPath(userDataPath), nextIndex, index)
  return {
    activeProfileId: nextIndex.activeProfileId,
    profiles: nextIndex.profiles
  }
}
