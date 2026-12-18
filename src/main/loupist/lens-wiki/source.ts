import { key } from '../contract'
import { worldDestination } from '../investment-storage'

export type Generation = { id: string; createdAt: number }

export function lensSource(
  installation: string,
  profile: Generation,
  projectId: string,
  scopeKey: string
) {
  const viewer = key('knowledge.local.viewer', profile.id, profile.createdAt, installation)
  const scope = JSON.stringify({ hostId: installation, owner: { project: projectId } })
  const destination = worldDestination(installation, profile.id, viewer, {
    owner: JSON.stringify(['project', projectId]),
    host: 'local',
    kind: 'project',
    view: 'lens'
  })
  return { scope, viewer, destination, scopeKey }
}

export type LensSource = ReturnType<typeof lensSource>
