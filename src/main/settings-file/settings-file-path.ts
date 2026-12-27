import { join } from 'node:path'
import { DEFAULT_LOCAL_ORCA_PROFILE_ID } from '../../shared/orca-profiles/orca-profiles'
import { SETTINGS_FILE_NAME } from '../../shared/settings/settings-file/settings-file-types'
import { getOrcaProfileDirectory } from '../orca-profiles/profile-storage-paths'

export function resolveSettingsFilePath(
  userDataPath: string,
  profileId: string = DEFAULT_LOCAL_ORCA_PROFILE_ID
): string {
  if (profileId !== DEFAULT_LOCAL_ORCA_PROFILE_ID) {
    return join(getOrcaProfileDirectory(profileId, userDataPath), SETTINGS_FILE_NAME)
  }
  return join(userDataPath, SETTINGS_FILE_NAME)
}
