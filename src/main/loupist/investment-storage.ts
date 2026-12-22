import {
  isCaseInsensitiveRuntimeRoot,
  normalizeRuntimePathForLocalPlatform
} from '../../shared/file-access/cross-platform-path'
import { key, requireThat } from './contract'
import type { GraphDestination } from './graph/desktop'

type Generation = { id: string; createdAt: number }

export function localBindingPath(path: string) {
  return process.platform === 'win32' && isCaseInsensitiveRuntimeRoot(path)
    ? normalizeRuntimePathForLocalPlatform(path, 'win32')
    : path
}

// Session, workspace and journal epoch fence live grants, never persisted ownership.
export function watchlistScope(
  installation: string,
  profile: Generation,
  kind: 'project' | 'bot',
  owner: Generation
) {
  requireThat(
    installation &&
      profile.id &&
      owner.id?.trim() &&
      Number.isSafeInteger(profile.createdAt) &&
      Number.isSafeInteger(owner.createdAt),
    'denied'
  )
  return key(
    'desktop.watchlist',
    installation,
    profile.id,
    profile.createdAt,
    'local',
    kind,
    owner.id,
    owner.createdAt
  )
}

export function chartScope(
  project: string,
  workspace: string,
  instance: string | undefined,
  directory: string
) {
  return key('chart', project, workspace, instance, directory)
}

export function worldDestination(
  installation: string,
  profileId: string,
  author: string,
  scope: Pick<GraphDestination, 'owner' | 'host' | 'kind'> & { view: 'world' | 'lens' }
) {
  requireThat(installation && profileId && author && scope.owner?.trim(), 'denied')
  return key(
    'world.destination',
    installation,
    profileId,
    author,
    scope.host,
    scope.kind,
    scope.owner,
    scope.view
  )
}
