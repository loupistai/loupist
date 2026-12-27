import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GlobalSettings } from '../../shared/settings/global-settings-types'
import { getDefaultSettings } from '../../shared/orca-profiles/constants'
import type { Store } from '../persistence/loading-store/store'

vi.mock('posthog-node', () => {
  throw new Error('Telemetry must not load the SDK')
})

const TEAM_ROOT = '/tmp/orca-telemetry-team-policy-test'
const PROFILE = {
  id: 'profile-1',
  name: 'Work',
  avatar: { kind: 'initials' as const, initials: 'W', color: 'neutral' as const },
  kind: 'cloud-linked' as const,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  lastOpenedAt: 1_700_000_000_000,
  cloud: {
    userId: 'user-1',
    cloudProfileId: 'cp-1',
    email: 'alice@acme.com',
    activeOrgId: 'org-1',
    linkedAt: 1_700_000_000_000
  }
}

function makeTeamSession(disableTelemetry: boolean) {
  return {
    accessToken: 'test-access-token',
    refreshToken: 'test-refresh-token',
    expiresAt: 1_700_003_600_000,
    identity: {
      userId: 'user-1',
      cloudProfileId: 'cp-1'
    },
    organizations: [{ orgId: 'org-1', name: 'Acme', role: 'member' }],
    capabilities: {
      activeOrgId: 'org-1',
      orgName: 'Acme',
      orgSlug: 'acme',
      tier: 'enterprise' as const,
      flags: { team_settings: true },
      teamPolicy: { orgIds: ['org-1'], disableTelemetry },
      refreshedAt: 1_700_000_000_000
    }
  }
}

function makeStore(): Store {
  let settings: GlobalSettings = {
    ...getDefaultSettings('/home'),
    telemetry: {
      optedIn: true,
      installId: '11111111-1111-4111-8111-111111111111',
      existedBeforeTelemetryRelease: false
    }
  }
  const stub: Pick<Store, 'getActivityBarPosition' | 'getSettings' | 'updateSettings'> = {
    getActivityBarPosition: () => 'side',
    getSettings: () => settings,
    updateSettings: (patch: Partial<GlobalSettings>) => {
      settings = { ...settings, ...patch }
      return settings
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub implements the Store methods used by the client.
  return stub as unknown as Store
}

describe('team policy changes while telemetry is disabled', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal('ORCA_BUILD_IDENTITY', 'stable')
    vi.stubGlobal('ORCA_POSTHOG_WRITE_KEY', 'phc_test_write_key')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it.each([true, false])(
    'keeps sharing off through policy changes and shutdown (initial veto %s)',
    async (veto) => {
      const { initializeActiveTeamProfile, observeActiveTeamSession, getActiveTeamCapabilities } =
        await import('../orca-profiles/cloud-auth/active-team-capabilities')
      initializeActiveTeamProfile(TEAM_ROOT, PROFILE)(makeTeamSession(veto))
      const client = await import('./client')
      const store = makeStore()
      let starts = 0
      let admissions = 0
      const stop = client.onTelemetryAvailable(() => {
        admissions++
      })
      client.initTelemetry(store, () => {
        starts++
      })
      const checkDisabled = () => {
        expect(client.isTelemetryEnabled()).toBe(false)
        expect(client.track('app_opened', {})).toBe(false)
        expect(starts).toBe(0)
        expect(admissions).toBe(0)
        expect(store.getSettings().telemetry?.sharingWasOff).toBe(true)
        expect(store.getSettings().telemetry?.sharingResumedDay).toBeUndefined()
      }
      const refresh = async (disabled: boolean) => {
        observeActiveTeamSession(TEAM_ROOT, PROFILE.id, makeTeamSession(disabled))
        await Promise.resolve()
        expect(getActiveTeamCapabilities()?.teamPolicy?.disableTelemetry).toBe(disabled)
        checkDisabled()
      }
      try {
        checkDisabled()
        await refresh(false)
        await refresh(false)
        await refresh(true)
        expect(store.getSettings().telemetry?.optedIn).toBe(true)
        await client.setOptIn('settings', false)
        await refresh(false)
        expect(store.getSettings().telemetry).toMatchObject({
          optedIn: false,
          installId: '11111111-1111-4111-8111-111111111111'
        })
        await client.shutdownTelemetry()
        await refresh(true)
        await refresh(false)
        expect(store.getSettings().telemetry?.optedIn).toBe(false)
      } finally {
        stop()
        observeActiveTeamSession(TEAM_ROOT, PROFILE.id, undefined)
      }
    }
  )
})
