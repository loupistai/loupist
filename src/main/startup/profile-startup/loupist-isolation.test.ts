import { resolveConsent } from '../../telemetry/consent'
import { loadPostHogSdk, isPostHogSdkLoaded } from '../../telemetry/posthog-transport'
import { resolveArtifactCloudApiUrl } from '../../artifacts/artifact-cloud-config'
import { blockedUpstream } from '../../network/upstream-policy'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  loupistAppData,
  loupistProfilePath
} from '../../../shared/app-lifecycle/identity/loupist-profile'
import { getDefaultUserDataPath, tryReadMetadata } from '../../../cli/runtime/profile/metadata'
import { resolveLaunchUserDataPath } from '../../../cli/runtime/profile/launch-user-data-path'
import { getRuntimeMetadataPath } from '../../../shared/remote-runtime/bootstrap/runtime-bootstrap'
import { resolveUserDataPath } from '../../orcad/host-runtime/orcad-app-paths'
import { createEncryptedApiKeyFileStore } from '../../credentials/encrypted-api-key-file-store'
import { getWorkspaceTokenDir } from '../../linear/accounts/linear-credential-paths'
import { getDevInstanceIdentity } from './dev-instance-identity'
import {
  createRuntimeTransportMetadata,
  RUNTIME_SOCKET_NAME_REGEX
} from '../../runtime/rpc/server/runtime-rpc-socket-metadata'
import { loadUpdaterService, getLoadedUpdateStatus } from '../../updater/updater-service-slot'
import {
  checkRemoteServerUpdater,
  getRemoteServerUpdaterSnapshot
} from '../../runtime/hosts/management/remote-server-updater'
import { resolveBunAotTarget } from '../../runtime/bun-aot-runtime-download'

import {
  getOrcaCloudAuthConfig,
  isOrcaCloudDevAuthEnabled
} from '../../orca-profiles/cloud-auth/profile-cloud-auth-config'
import { skillShareIdFromArguments } from '../../../shared/skills/sharing/skill-share-link'

// Exercise the bare CLI fallback even under the desktop test harness.
vi.mock('../../../shared/app-lifecycle/app-environment', () => ({ hasAppEnvironment: () => false }))
vi.mock('../../orca-profiles/managed-policy/managed-policy-state', () => ({
  isDeviceManaged: () => false
}))

let home: string
let appData: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'loupist-profile-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'))
  vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'))
  for (const key of [
    'LOUPIST_USER_DATA_PATH',
    'LOUPIST_SERVER_DATA_PATH',
    'ORCA_DEV_CLI_INVOCATION',
    'ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT'
  ]) {
    vi.stubEnv(key, undefined)
  }
  appData = loupistAppData()
  mkdirSync(appData, { recursive: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

it('starts from empty Loupist roots regardless of prior Orca and Loupist profile inputs', async () => {
  const old = join(appData, 'Loupist')
  mkdirSync(old)
  writeFileSync(join(old, 'state.db'), 'unreadable legacy data')
  vi.stubEnv('ORCA_USER_DATA_PATH', old)
  vi.stubEnv('ORCA_USER_DATA', join(home, '.orca'))
  vi.stubEnv('ORCA_DEV_USER_DATA_PATH', join(appData, 'orca-dev'))
  const desktop = join(appData, 'loupist-desktop')
  expect(getDefaultUserDataPath()).toBe(desktop)
  expect(resolveLaunchUserDataPath()).toBe(desktop)
  expect(await resolveUserDataPath()).toBe(join(appData, 'loupist-server'))
  expect(await getWorkspaceTokenDir()).toBe(join(desktop, 'credentials', 'linear-tokens'))
  vi.stubEnv('ORCA_DEV_CLI_INVOCATION', '1')
  expect(getDefaultUserDataPath()).toBe(join(appData, 'loupist-dev'))
  expect(resolveLaunchUserDataPath()).toBe(getDefaultUserDataPath())
  expect(readdirSync(appData)).toEqual(['Loupist'])
  expect(readdirSync(old)).toEqual(['state.db'])
})

it('keeps a nested dev shell in the launching app’s worktree profile under a disposable home', () => {
  const requested = join(appData, 'loupist-dev-wt', '0123456789')
  vi.stubEnv('HOME', join(requested, 'home'))
  vi.stubEnv('USERPROFILE', join(requested, 'home'))
  vi.stubEnv('ORCA_DEV_CLI_INVOCATION', '1')
  vi.stubEnv('ORCA_USER_DATA_PATH', requested)
  vi.stubEnv('LOUPIST_USER_DATA_PATH', requested)
  vi.stubEnv('LOUPIST_DEV_APP_DATA', appData)
  expect(getDefaultUserDataPath()).toBe(requested)
  vi.stubEnv('LOUPIST_DEV_APP_DATA', join(appData, 'foreign'))
  expect(() => getDefaultUserDataPath()).toThrow(/outside/)
})

it('refuses a foreign override, an escaping worktree profile and a linked root', async () => {
  const old = join(appData, 'orca')
  mkdirSync(old)
  vi.stubEnv('LOUPIST_USER_DATA_PATH', old)
  expect(() => getDefaultUserDataPath()).toThrow(/outside/)
  await expect(
    loupistProfilePath(appData, 'dev', join(appData, 'loupist-dev-wt', '..', 'orca'))
  ).rejects.toThrow(/outside/)
  const root = join(appData, 'loupist-dev-wt')
  const worktree = join(root, '0123456789')
  expect(await loupistProfilePath(appData, 'dev', worktree)).toBe(worktree)
  symlinkSync(old, root, 'junction')
  await expect(loupistProfilePath(appData, 'dev', worktree)).rejects.toThrow(/linked/)
  vi.stubEnv('ORCA_DEV_CLI_INVOCATION', '1')
  vi.stubEnv('LOUPIST_USER_DATA_PATH', worktree)
  vi.stubEnv('ORCA_USER_DATA_PATH', worktree)
  expect(() => resolveLaunchUserDataPath()).toThrow(/linked/)
})

it('does not discover Orca metadata or sweep its sockets', () => {
  writeFileSync(join(home, 'orca-runtime.json'), '{"pid":1}')
  expect(tryReadMetadata(home)).toBeNull()
  writeFileSync(getRuntimeMetadataPath(home), '{"pid":2}')
  expect(tryReadMetadata(home)?.pid).toBe(2)
  expect(RUNTIME_SOCKET_NAME_REGEX.test('o-123-abcd.sock')).toBe(false)
  const socket = createRuntimeTransportMetadata(home, 123, 'darwin', 'abcd')
  expect(basename(socket.endpoint)).toBe('loupist-123-abcd.sock')
  expect(RUNTIME_SOCKET_NAME_REGEX.test(basename(socket.endpoint))).toBe(true)
  expect(createRuntimeTransportMetadata(home, 123, 'win32', 'abcd').endpoint).toBe(
    '\\\\.\\pipe\\loupist-123-abcd'
  )
  if (process.getuid) {
    expect(createRuntimeTransportMetadata(home.repeat(20), 123, 'darwin').endpoint).toMatch(
      /^\/tmp\/\.loupist-daemon-/
    )
  }
})

it('pins a distinct pre-ready Keychain name across branch identities', () => {
  const a = getDevInstanceIdentity(true, { ORCA_DEV_REPO_ROOT: join(home, 'a') })
  const b = getDevInstanceIdentity(true, { ORCA_DEV_REPO_ROOT: join(home, 'b') })
  expect(a.appName).toBe('Loupist Dev')
  expect(b.appName).toBe(a.appName)
  expect(b.appUserModelId).not.toBe(a.appUserModelId)
  expect(getDevInstanceIdentity(false).appName).toBe('Loupist')
})

it('blocks release access even with inherited development overrides', async () => {
  vi.stubEnv('ORCA_PLUGIN_AUTO_UPDATE', '1')
  expect(getLoadedUpdateStatus()).toMatchObject({ state: 'error', retryable: false })
  await expect(loadUpdaterService()).rejects.toThrow(/unavailable/)
  await expect(getRemoteServerUpdaterSnapshot('host')).resolves.toMatchObject({
    support: { automatic: false, reason: 'updater-unavailable' }
  })
  await expect(checkRemoteServerUpdater('host')).rejects.toThrow('remote_update_manual_required')
  expect(resolveBunAotTarget('darwin', 'arm64')).toBeNull()
})

it('ignores upstream share links and inherited cloud clients in packaged and dev builds', () => {
  expect(skillShareIdFromArguments(['orca://skills/share/abc'])).toBeNull()
  expect(skillShareIdFromArguments(['loupist://skills/share/abc'])).toBe('abc')
  const env = {
    ORCA_CLOUD_DEV_AUTH: '1',
    ORCA_CLOUD_API_URL: 'https://example.invalid',
    ORCA_CLOUD_CLIENT_ID: 'test'
  }
  expect(isOrcaCloudDevAuthEnabled(env, false)).toBe(false)
  expect(getOrcaCloudAuthConfig(env, false, false).configured).toBe(false)
  expect(getOrcaCloudAuthConfig(env, true, true).configured).toBe(false)
})

it('rejects a credential directory redirected to a prior installation', async () => {
  const desktop = getDefaultUserDataPath()
  mkdirSync(desktop)
  const old = join(home, '.orca')
  mkdirSync(old)
  const store = createEncryptedApiKeyFileStore({
    fileName: 'fixture.enc',
    envelopePrefix: 'fixture:',
    providerLabel: 'fixture',
    logScope: 'fixture'
  })
  expect(await store.has()).toBe(false)
  symlinkSync(old, join(desktop, 'credentials'), 'junction')
  await expect(store.has()).rejects.toThrow(/linked/)
  await expect(store.clear()).rejects.toThrow(/linked/)
  await expect(getWorkspaceTokenDir()).rejects.toThrow(/linked/)
  expect(readdirSync(old)).toEqual([])
})

it('denies hosted traffic despite opt-in and development overrides', async () => {
  expect(
    resolveConsent({
      telemetry: { optedIn: true, installId: 'test', existedBeforeTelemetryRelease: false }
    }).effective
  ).toBe('disabled')
  await loadPostHogSdk()
  expect(isPostHogSdkLoaded()).toBe(false)
  expect(() => resolveArtifactCloudApiUrl('https://share.onorca.dev', {}, false)).toThrow(
    /disabled/
  )
  for (const url of [
    'https://login.onorca.dev',
    'https://orca.dev/v1/feedback',
    'https://us.i.posthog.com',
    'https://o1.ingest.sentry.io',
    'https://raw.githubusercontent.com/stablyai/orca/main/x',
    'https://api.github.com/repos/stablyai/orca/releases'
  ]) {
    expect(blockedUpstream(url)).toBe(true)
  }
  expect(blockedUpstream('https://github.com/loupistai/loupist')).toBe(false)
})
