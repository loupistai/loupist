import { expect, it } from 'vitest'
import { resolveUpdateChannel } from './policy'

const marker = { version: '0.3.2', commit: '9'.repeat(40), channel: 'nsis' }
const host: Parameters<typeof resolveUpdateChannel>[0] = {
  ...marker,
  platform: 'win32',
  arch: 'x64',
  packaged: true,
  standardDesktop: true,
  serve: false,
  env: {},
  tag: 'v0.3.2',
  marker: async () => marker,
  noPackageIdentity: async () => true,
  verifiedInstaller: async () => true,
  verifiedMac: async () => true
}

it('requires matching tag, commit, runtime and install identity regardless of inherited overrides', async () => {
  const mac = {
    ...host,
    platform: 'darwin' as const,
    arch: 'arm64',
    marker: async () => ({ ...marker, channel: 'mac' })
  }
  expect(await resolveUpdateChannel(mac)).toBe('mac')
  expect(await resolveUpdateChannel({ ...mac, verifiedMac: async () => false })).toBe('disabled')
  expect(await resolveUpdateChannel(host)).toBe('nsis')
  for (const patch of [
    { tag: null },
    { tag: 'v0.3.3' },
    { packaged: false },
    { serve: true },
    { standardDesktop: false },
    { arch: 'ia32' },
    { version: '0.3.2-dev' },
    { commit: '0'.repeat(40) },
    { marker: async () => null },
    { env: { ORCA_BACKGROUND_LAUNCH: '1', ORCA_E2E_FOREGROUND: '1' } },
    { env: { ORCA_ORCAD_SIDECAR: '1' } },
    { env: { LOUPIST_QA: '1' } },
    { env: { ELECTRON_RENDERER_URL: 'https://example.org' } },
    { env: { ORCA_E2E_HEADLESS: '1' } },
    { env: { ORCA_DEV_CLI_INVOCATION: '1' } }
  ]) {
    for (const target of [host, mac]) {
      expect(
        await resolveUpdateChannel({
          ...target,
          ...patch,
          env: { ORCA_PLUGIN_AUTO_UPDATE: '1', ...patch.env }
        })
      ).toBe('disabled')
    }
  }
})

it('vetoes Store payloads and requires an affirmative no-package result from this process', async () => {
  expect(await resolveUpdateChannel({ ...host, windowsStore: true })).toBe('store')
  expect(await resolveUpdateChannel({ ...host, marker: async () => ({ channel: 'store' }) })).toBe(
    'store'
  )
  for (const patch of [
    { noPackageIdentity: async () => false },
    {
      noPackageIdentity: async () => {
        throw new Error('binding unavailable')
      }
    },
    { verifiedInstaller: async () => false },
    { marker: async () => ({ ...marker, channel: 'mac' }) }
  ]) {
    expect(await resolveUpdateChannel({ ...host, ...patch })).toBe('disabled')
  }
})
