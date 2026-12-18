import formats from '../../shared/loupist/upgrade/formats.json'
import { randomUUID } from 'node:crypto'
import {
  createDefaultLocalOrcaProfile,
  DEFAULT_LOCAL_ORCA_PROFILE_NAME,
  ORCA_PROFILE_INDEX_SCHEMA_VERSION,
  type CreateLocalOrcaProfileArgs,
  type OrcaProfileIndex,
  type OrcaProfileSummary
} from '../../shared/orca-profiles/orca-profiles'
import {
  getOrcaProfileDataFile,
  getOrcaProfileDirectory,
  getOrcaProfileStateDatabaseFile
} from './profile-storage-paths'
import { sanitizeProfileName } from './profile-index-schema'

export type ActiveOrcaProfileState = {
  index: OrcaProfileIndex
  profile: OrcaProfileSummary
  dataFile: string
  stateDatabaseFile: string
  profileDirectory: string
}

export function createInitialProfileIndex(now = Date.now()): OrcaProfileIndex {
  const profile = createDefaultLocalOrcaProfile(now)
  return {
    schemaVersion: ORCA_PROFILE_INDEX_SCHEMA_VERSION,
    generation: formats.generation,
    activeProfileId: profile.id,
    profiles: [profile]
  }
}

export function getActiveProfile(index: OrcaProfileIndex): OrcaProfileSummary {
  return (
    index.profiles.find((profile) => profile.id === index.activeProfileId) ??
    index.profiles[0] ??
    createDefaultLocalOrcaProfile(Date.now())
  )
}

export function buildActiveOrcaProfileState(
  index: OrcaProfileIndex,
  profile: OrcaProfileSummary,
  userDataPath: string
): ActiveOrcaProfileState {
  return {
    index,
    profile,
    dataFile: getOrcaProfileDataFile(profile.id, userDataPath),
    stateDatabaseFile: getOrcaProfileStateDatabaseFile(profile.id, userDataPath),
    profileDirectory: getOrcaProfileDirectory(profile.id, userDataPath)
  }
}

export function createLocalProfile(args: CreateLocalOrcaProfileArgs): OrcaProfileSummary {
  const now = Date.now()
  const name = sanitizeProfileName(args.name)
  return {
    id: `local-${randomUUID()}`,
    name,
    avatar: {
      kind: 'initials',
      initials: (
        name.match(/[A-Za-z0-9]/)?.[0] ?? DEFAULT_LOCAL_ORCA_PROFILE_NAME[0]
      ).toUpperCase(),
      color: 'neutral'
    },
    kind: 'local',
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: now
  }
}
