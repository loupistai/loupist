import { basename, join } from 'node:path'
import { getOrcaProfileBrowserDefaultPartition } from '../../../../shared/orca-profiles/orca-profiles'
import { isProfileOwnedSessionPartition } from '../../sessions/profiles/browser-session-persisted-profile-validation'

const STAGE_ID = /^\d{13}-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/

// The retired importer staged Cookies-<partition>-<timestamp>-<UUID> under userData only.
export function isOwnedCookieStagePath(
  userDataPath: string,
  activeOrcaProfileId: string,
  partition: string,
  path: string
): boolean {
  if (
    partition !== getOrcaProfileBrowserDefaultPartition(activeOrcaProfileId) &&
    !isProfileOwnedSessionPartition(partition.slice(-36), partition, activeOrcaProfileId)
  ) {
    return false
  }
  const name = basename(path)
  const prefix = `Cookies-${partition.slice('persist:'.length)}-`
  return (
    name.startsWith(prefix) &&
    STAGE_ID.test(name.slice(prefix.length)) &&
    path === join(userDataPath, 'cookie-import-staging', name)
  )
}
