import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import type { OrcaProfileSummary } from '../../../shared/orca-profiles/orca-profiles'
import { readStoredTeamPolicySession } from '../cloud-session/profile-cloud-session-store'
import { initializeManagedPolicy } from '../managed-policy/managed-policy-state'
import { initializeActiveTeamProfile } from './active-team-capabilities'

export async function initializeTeamCapabilities(
  userDataPath: string,
  profile: OrcaProfileSummary
): Promise<void> {
  await initializeManagedPolicy()
  const finish = initializeActiveTeamProfile(userDataPath, profile)
  if (product.hostedServicesEnabled && profile.cloud) {
    finish(await readStoredTeamPolicySession(profile.id, userDataPath))
  }
}
