import { store } from './keychain.test-fixture'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { simulatePackagedMac } from '../../macos-keychain/packaged-mac.test-fixture'
import { ProviderKeychainDisabledError } from '../../macos-keychain/generic-password'
import { writeLargeKeychainPassword } from '../../macos-keychain/write-large-password'
import { readClaudeOAuthCredentials } from '../../rate-limits/providers/claude/claude-oauth-credentials'
import {
  describeClaudeProfile,
  prepareClaudeProfileDirectory
} from '../profiles/claude-profile-paths'
import { transferStagedClaudeCredentials } from '../sign-in/claude-reauth-credentials'
import { removeClaudeAccountFolder } from '../sign-in/claude-account-folder'
import {
  claudeKeychainService,
  deleteClaudeKeychainCredentials,
  snapshotClaudeKeychainCredentials
} from './keychain'
import {
  forgetKeychainApproval,
  readClaudeKeychainPassword,
  startKeychainApprovalRead
} from './keychain-approval-reads'

let real: string
let staged: string
const key = (dir?: string, account = 'synthetic') => `${claudeKeychainService(dir)}:${account}`
const login = (accessToken: string) => JSON.stringify({ claudeAiOauth: { accessToken } })
const folder = (dir: string) => ({ configDir: dir, readPath: dir })
const promote = () => transferStagedClaudeCredentials(folder(staged), folder(real), null, true)

beforeEach(() => {
  simulatePackagedMac()
  store.home = mkdtempSync(join(tmpdir(), 'claude-kc-'))
  vi.spyOn(getAppEnvironment(), 'getPath').mockReturnValue(store.home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
  const profile = describeClaudeProfile(store.home, 'one', {
    runtime: 'host',
    executionHostId: 'local'
  })
  prepareClaudeProfileDirectory(store.home, profile, store.home)()
  real = profile.home
  staged = join(dirname(real), '.reauth-98765432-4444-4567-8abc-0123456789ab')
  mkdirSync(staged)
  store.items.set(key(), login('system'))
})
afterEach(() => {
  forgetKeychainApproval(claudeKeychainService(real))
  store.items.clear()
  store.denied.clear()
  store.calls = 0
  rmSync(store.home, { recursive: true, force: true })
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('keeps the unsuffixed login exclusive to System default, distinguishing absence, denial and a readable file', async () => {
  const options = { keychainConfigDir: real, credentialsFileConfigDir: real }
  expect(
    await readClaudeOAuthCredentials({
      ...options,
      keychainConfigDir: join(store.home, 'system'),
      unsuffixedKeychainFallback: true
    })
  ).toMatchObject({ token: 'system', source: 'legacy-keychain' })
  expect(await readClaudeOAuthCredentials(options)).toEqual({
    token: null,
    source: 'none',
    hasRefreshableCredentials: false
  })
  store.items.set(key(real), login('managed'))
  expect(await readClaudeOAuthCredentials(options)).toMatchObject({
    token: 'managed',
    source: 'scoped-keychain'
  })
  store.denied.add(key(real))
  expect(await readClaudeOAuthCredentials(options)).toMatchObject({
    token: null,
    keychainUnavailable: true
  })
  writeFileSync(join(real, '.credentials.json'), login('file'))
  expect(await readClaudeOAuthCredentials(options)).toMatchObject({
    token: 'file',
    source: 'credentials-file'
  })
})

it.each(['background', 'unpacked', 'test', 'redirected', 'e2e'])(
  'refuses all access and marks no changes during %s launches',
  async (mode) => {
    const { replace } = await snapshotClaudeKeychainCredentials(real)
    store.calls = 0
    if (mode === 'background') {
      vi.stubEnv('ORCA_BACKGROUND_LAUNCH', '1')
    }
    if (mode === 'unpacked') {
      vi.mocked(getAppEnvironment().isPackaged).mockReturnValue(false)
    }
    if (mode === 'test') {
      vi.stubEnv('NODE_ENV', 'test')
    }
    if (mode === 'redirected') {
      vi.stubEnv('HOME', join(store.home, 'redirected'))
    }
    if (mode === 'e2e') {
      vi.stubEnv('ORCA_E2E_USER_DATA_DIR', store.home)
    }
    const touched = vi.fn()
    for (const value of [null, login('small'), login('x'.repeat(6900))]) {
      await expect(replace(real, value, touched)).rejects.toBeInstanceOf(
        ProviderKeychainDisabledError
      )
    }
    await expect(deleteClaudeKeychainCredentials(staged)).rejects.toBeInstanceOf(
      ProviderKeychainDisabledError
    )
    await expect(writeLargeKeychainPassword('fixture', 'synthetic', 'x', 1)).rejects.toBeInstanceOf(
      ProviderKeychainDisabledError
    )
    expect(await readClaudeOAuthCredentials({ credentialsFileConfigDir: real })).toMatchObject({
      token: null,
      keychainUnavailable: true
    })
    expect(touched).not.toHaveBeenCalled()
    expect(store.calls).toBe(0)
  }
)

it.each([4, 6900])(
  'promotes over cleared credentials, merges MCP and restores exact aliases on rollback (%i bytes)',
  async (size) => {
    const alias = sep === '/' ? '$HOME/claude-profiles/one/home' : `${real}/`
    const mcpOAuth = { server: { token: 'x'.repeat(size) } }
    store.items.set(key(real), JSON.stringify({ claudeAiOauth: { expiresAt: 0 } }))
    store.items.set(key(alias), JSON.stringify({ mcpOAuth }))
    store.items.set(key(staged), login('fresh'))
    const previous = new Map(store.items)
    const rollback = await promote()
    expect(JSON.parse(store.items.get(key(real))!)).toEqual({
      claudeAiOauth: { accessToken: 'fresh' },
      mcpOAuth
    })
    expect(store.items.has(key(alias))).toBe(false)
    await rollback()
    expect(store.items).toEqual(previous)
  }
)

it('rolls back an unverified write and refuses an unreadable snapshot', async () => {
  store.items.set(key(staged), login('fresh'))
  store.items.set(key(real), login('old'))
  const previous = new Map(store.items)
  store.corruptNextWrite = true
  await expect(promote()).rejects.toThrow('verify')
  expect(store.items).toEqual(previous)
  store.denied.add(key(real))
  await expect(promote()).rejects.toThrow('existing')
  expect(store.items).toEqual(previous)
})

it('cannot promote or delete a login when the ownership marker belongs to another account', async () => {
  store.items.set(key(real), login('managed'))
  store.items.set(key(staged), login('fresh'))
  writeFileSync(
    join(dirname(real), 'profile.json'),
    JSON.stringify({ version: 1, accountId: 'other', runtime: 'host' })
  )
  await expect(promote()).rejects.toThrow()
  await expect(deleteClaudeKeychainCredentials(real)).rejects.toThrow()
  expect(store.calls).toBe(0)
})

it.skipIf(process.platform === 'win32')(
  'cleans only owned services for this OS account and ignores a symlink to another login',
  async () => {
    const other = join(store.home, 'other')
    mkdirSync(other)
    symlinkSync(other, join(dirname(real), '.reauth-abcdef12-1234-4111-8222-123456789abc'))
    store.items.set(key(other), login('untouched'))
    store.items.set(key(real, 'another'), login('untouched'))
    const preserved = new Map(store.items)
    store.items.set(key(real), login('managed'))
    store.items.set(key(staged), login('stale'))
    store.items.set(key(`${real}/`), login('alias'))
    await expect(deleteClaudeKeychainCredentials(other)).rejects.toThrow()
    vi.stubEnv('CLAUDE_CONFIG_DIR', real)
    await expect(deleteClaudeKeychainCredentials(real)).rejects.toThrow()
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
    await removeClaudeAccountFolder(store.home, 'one')
    expect(store.items).toEqual(preserved)
  }
)

it('detaches a timed-out approval before snapshotting the current login', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const service = claudeKeychainService(real)
  const pending = Promise.withResolvers<void>()
  const old = startKeychainApprovalRead(service, 'synthetic', pending.promise)
  const poll = expect(readClaudeKeychainPassword(service, 'synthetic')).rejects.toMatchObject({
    code: 'ETIMEDOUT'
  })
  await vi.advanceTimersByTimeAsync(3_250)
  await poll
  store.denied.add(key(real))
  const snapshot = snapshotClaudeKeychainCredentials(real).catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(0)
  const superseded = new Error('Superseded login')
  pending.reject(superseded)
  await expect(old).rejects.toBe(superseded)
  expect(await snapshot).toMatchObject({ code: 51 })
})
