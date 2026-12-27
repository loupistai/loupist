import { afterEach, describe, expect, it } from 'vitest'
import { installFakeAppEnvironment } from '../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import {
  allowsPlaintextOrcaCloudSession,
  getOrcaCloudAuthConfig,
  getOrcaPushGatewayUrl,
  isPackagedOrcaBuild,
  isOrcaCloudDevAuthEnabled
} from './profile-cloud-auth-config'

const DEV_OVERRIDES = {
  ORCA_CLOUD_API_URL: 'http://127.0.0.1:8787',
  ORCA_CLOUD_CLIENT_ID: 'local-client',
  ORCA_CLOUD_DEV_AUTH: '1',
  ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION: '1'
}

describe('Orca cloud auth config read from the installed app environment', () => {
  afterEach(() => installFakeAppEnvironment())

  const unavailable = {
    configured: false,
    setupMessage: 'Cloud sign-in is unavailable in this local Loupist build.'
  }

  it.each([true, false])(
    'refuses hosted defaults and development overrides (packaged: %s)',
    (packaged) => {
      installFakeAppEnvironment({ isPackaged: () => packaged })
      expect(isPackagedOrcaBuild()).toBe(packaged)
      expect(isOrcaCloudDevAuthEnabled(DEV_OVERRIDES)).toBe(false)
      expect(allowsPlaintextOrcaCloudSession(DEV_OVERRIDES)).toBe(false)
      expect(getOrcaCloudAuthConfig(DEV_OVERRIDES)).toEqual(unavailable)
      expect(getOrcaCloudAuthConfig({})).toEqual(unavailable)
      expect(getOrcaPushGatewayUrl({ ORCA_PUSH_GATEWAY_URL: 'http://127.0.0.1:9000' })).toBe(
        packaged ? 'https://push.onorca.dev' : 'http://127.0.0.1:9000'
      )
    }
  )

  it.each([true, false])('refuses HTTPS overrides even with both keys (managed: %s)', (managed) => {
    installFakeAppEnvironment({ isPackaged: () => true })

    expect(
      getOrcaCloudAuthConfig(
        {
          ORCA_CLOUD_API_URL: 'https://spoofed.example.test',
          ORCA_CLOUD_CLIENT_ID: 'spoofed-client'
        },
        true,
        managed
      )
    ).toEqual(unavailable)
  })
})
