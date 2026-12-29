import { failureStage } from './storage/stage'
import { app } from 'electron'
import type { mainProcessState } from '../startup/main-process-state'
import { isHostShuttingDown } from '../startup/quit/host-shutdown-state'
import { requireThat } from './contract'
import { installDesktopGraph, recordRegistrationFailure } from './desktop-knowledge-graph'
import { desktopKnowledgeSignal } from './lifetime'
import { desktopKnowledgeResources } from './desktop-knowledge-resources'
import type { KnowledgeSession } from './knowledge-operations'
import { registerProfileKnowledge } from './receipt-client'
import { invalidateWorldConfiguration } from './world/publisher'

type Context = () => KnowledgeSession | undefined
type State = typeof mainProcessState
let desktop = false

function install(
  state: State,
  profileId: string,
  directory: string,
  addonPath: string,
  addonSha256: string
) {
  const admission = state.profileStateAdmission
  const active = state.activeOrcaProfile
  const store = state.store
  requireThat(
    admission &&
      active &&
      store &&
      active.profile.id === profileId &&
      active.profileDirectory === directory &&
      store.getProfileStorageDirectory() === directory,
    'denied'
  )
  const assertAdmission = () => {
    requireThat(
      !desktopKnowledgeSignal.aborted &&
        !isHostShuttingDown() &&
        !state.isQuitting &&
        state.store === store &&
        state.activeOrcaProfile === active &&
        state.profileStateAdmission === admission &&
        store.getProfileStorageDirectory() === directory,
      'denied'
    )
    admission.assertActive()
  }
  assertAdmission()
  const heads = new Set<string>()
  const client = registerProfileKnowledge<Context>(directory, {
    profileId,
    addonPath,
    addonSha256,
    desktopSetup: true,
    current: (resolve) => resolve(),
    invalidate: invalidateWorldConfiguration(heads)
  })

  try {
    installDesktopGraph(state, client)
  } catch (error) {
    // An unavailable read adapter must not disable private Setup.
    recordRegistrationFailure(active, failureStage(error, 'registration'))
  }
}

export async function registerDesktopKnowledge(state: State) {
  if (
    desktop ||
    desktopKnowledgeSignal.aborted ||
    !['darwin', 'win32'].includes(process.platform) ||
    (!app.isPackaged && !process.env.LOUPIST_DEV_KNOWLEDGE_SHA256) ||
    state.isServeMode
  ) {
    return
  }
  const profile = state.activeOrcaProfile
  try {
    const { profileId, directory, addonPath, addonSha256 } = await desktopKnowledgeResources(state)
    desktopKnowledgeSignal.throwIfAborted()
    install(state, profileId, directory, addonPath, addonSha256)
    desktop = true
    if (!app.isPackaged && process.env.ORCA_STARTUP_DIAGNOSTICS === '1') {
      console.info('[startup] Registered local knowledge services')
    }
    desktopKnowledgeSignal.addEventListener(
      'abort',
      () => {
        desktop = false
      },
      { once: true }
    )
  } catch (error) {
    // Knowledge registration is optional for execution receipts.
    recordRegistrationFailure(profile, failureStage(error, 'registration'))
  }
}
