import type { OrcaProfileSummary } from '../../shared/orca-profiles/orca-profiles'
import {
  LoupistDomainError,
  storageDetails,
  type StorageStage
} from '../../shared/loupist/domain-error'
import type { mainProcessState } from '../startup/main-process-state'
import { requireThat } from './contract'
import { desktopKnowledgeSignal } from './lifetime'
import type { Client } from './graph/context'

type State = typeof mainProcessState
export type { WorldContext } from './graph/context'
const registrationFailures = new WeakMap<OrcaProfileSummary, StorageStage>()

export function recordRegistrationFailure(
  profile: State['activeOrcaProfile'],
  failure: StorageStage
) {
  if (profile && !desktopKnowledgeSignal.aborted) {
    const { stage } = storageDetails(failure)
    registrationFailures.set(profile.profile, stage)
    console.error('[Loupist] Knowledge registration failed', { stage })
  }
}

export function missingKnowledgeClient(profile: OrcaProfileSummary) {
  const stage = !desktopKnowledgeSignal.aborted ? registrationFailures.get(profile) : undefined
  return new LoupistDomainError('missing-binary', undefined, stage)
}

let installed:
  | {
      state: State
      client: Client
      profile: State['activeOrcaProfile']
      admission: State['profileStateAdmission']
      store: State['store']
    }
  | undefined

export function installDesktopGraph(state: State, client: Client) {
  const { activeOrcaProfile: profile, profileStateAdmission: admission, store } = state
  requireThat(
    !installed && !desktopKnowledgeSignal.aborted && profile && admission && store,
    'unavailable'
  )
  admission.assertActive()
  registrationFailures.delete(profile.profile)
  installed = { state, client, profile, admission, store }
  desktopKnowledgeSignal.addEventListener(
    'abort',
    () => {
      installed = undefined
    },
    { once: true }
  )
}

export function workspaceKnowledgeClient() {
  const active = installed
  if (
    !active ||
    active.state.activeOrcaProfile !== active.profile ||
    active.state.profileStateAdmission !== active.admission ||
    desktopKnowledgeSignal.aborted
  ) {
    return undefined
  }
  active.admission?.assertActive()
  return active.client
}

export async function workspaceModelCatalogOwner() {
  const active = installed
  if (
    !active ||
    active.state.activeOrcaProfile !== active.profile ||
    active.state.profileStateAdmission !== active.admission ||
    desktopKnowledgeSignal.aborted
  ) {
    return null
  }
  active.admission?.assertActive()
  return (await active.state.core.runtime?.structuredAgentModelCatalogOwner()) ?? null
}
