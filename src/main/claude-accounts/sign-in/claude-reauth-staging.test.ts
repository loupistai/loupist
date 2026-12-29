import { store } from '../runtime-auth/keychain.test-fixture'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { getDefaultSettings } from '../../../shared/orca-profiles/constants'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { createEmptyRateLimitState } from '../../../shared/agent-usage/rate-limits/rate-limit-state-factory'
import { CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE } from '../../../shared/agent-accounts/claude/claude-sign-in-link'
import { ClaudeProfileRouter } from '../profiles/routing/claude-profile-router'
import { ClaudeAccountService } from '../service'
import { CLAUDE_SIGN_IN_NOT_FINISHED_MESSAGE } from './claude-account-registration'
import type { ClaudeCommandConfig } from './claude-command-process'

import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { simulatePackagedMac } from '../../macos-keychain/packaged-mac.test-fixture'
import {
  describeClaudeProfile,
  prepareClaudeProfileDirectory
} from '../profiles/claude-profile-paths'
import { claudeKeychainService } from '../runtime-auth/keychain'

const items = store.items
const key = (dir: string) => `${claudeKeychainService(dir)}:synthetic`
const roots: string[] = []
afterEach(() => {
  roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true }))
  items.clear()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const writeLogin = (dir: string, oauthAccount: object, creds?: object, extra?: object) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({ ...extra, oauthAccount }))
  if (creds) {
    writeFileSync(join(dir, '.credentials.json'), JSON.stringify(creds))
  }
}
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const oauth = (k: 'a' | 'b') => ({
  emailAddress: `${k}@example.test`,
  organizationUuid: `org-${k}`,
  organizationName: `Org ${k.toUpperCase()}`
})

it('flags mismatches, isolates refused/failed re-auth, and merges mcpOAuth only on same-account re-auth', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-reauth-'))
  roots.push(root)
  store.home = root
  simulatePackagedMac()
  vi.spyOn(getAppEnvironment(), 'getPath').mockReturnValue(root)
  const home = (id: string) => join(root, 'claude-profiles', id, 'home')
  const row = (k: 'a' | 'b') => ({
    id: k,
    email: `${k}@example.test`,
    organizationUuid: `org-${k}`,
    organizationName: `Org ${k.toUpperCase()}`,
    managedAuthPath: home(k),
    managedAuthRuntime: 'host' as const,
    wslDistro: null,
    authMethod: 'subscription-oauth' as const,
    createdAt: 1,
    updatedAt: 1,
    lastAuthenticatedAt: 1
  })
  let settings: GlobalSettings = {
    ...getDefaultSettings('/tmp'),
    claudeManagedAccounts: [row('a'), row('b')]
  }
  const runLogin = vi.fn(async (_args: string[], _cfg: ClaudeCommandConfig) => '')
  const router = new ClaudeProfileRouter({
    getSettings: () => settings,
    dataRoot: root,
    userHome: root,
    env: {}
  })
  const service = new ClaudeAccountService(
    { getSettings: () => settings, updateSettings: (p) => (settings = { ...settings, ...p }) },
    {
      evictInactiveClaudeCache: vi.fn(),
      refreshForClaudeAccountChange: vi.fn(async () => createEmptyRateLimitState())
    },
    {
      router,
      syncForCurrentSelection: vi.fn(async () => {}),
      publishAll: vi.fn(async () => {}),
      prepareAccountFolder: vi.fn(async (id: string) => {
        prepareClaudeProfileDirectory(
          root,
          describeClaudeProfile(root, id, { runtime: 'host', executionHostId: 'local' }),
          root
        )()
        return { configDir: home(id), readPath: home(id) }
      }),
      removeAccountFolder: vi.fn(async (id: string) =>
        rmSync(join(root, 'claude-profiles', id), { recursive: true, force: true })
      ),
      getRuntimeConfigDir: () => join(root, '.claude')
    },
    runLogin
  )
  const nextLogin = (account: object, creds?: object) =>
    runLogin.mockImplementationOnce(async (_a, cfg) => {
      expect(cfg.windowsPath).not.toBe(home('a'))
      writeLogin(cfg.windowsPath, account, creds)
      return ''
    })

  const origCreds = { claudeAiOauth: { accessToken: 'tok-a' }, mcpOAuth: { s1: { token: 'keep' } } }
  writeLogin(home('a'), oauth('a'), origCreds, {
    projects: { '/repo': { hasTrustDialogAccepted: true } }
  })
  writeLogin(home('b'), oauth('b'), { claudeAiOauth: { accessToken: 'tok-b' } })

  const original = key(home('a'))
  items.set(original, JSON.stringify(origCreds))
  for (const cancel of [true, false]) {
    const signIn = await service.beginSignIn({ accountId: 'a' })
    writeLogin(signIn.configDir, oauth('b'))
    items.set(key(signIn.configDir), JSON.stringify({ claudeAiOauth: { accessToken: 'wrong' } }))
    await (cancel
      ? service.cancelSignIn(signIn)
      : expect(service.finishSignIn(signIn)).rejects.toThrow('already uses'))
    expect([...items]).toEqual([[original, JSON.stringify(origCreds)]])
  }
  items.clear()
  const added = await service.beginSignIn()
  writeLogin(added.configDir, { emailAddress: 'new@example.test' })
  items.set(key(added.configDir), JSON.stringify(origCreds))
  expect((await service.finishSignIn(added)).activeAccountId).toBeNull()
  expect((await service.selectAccount(added.accountId)).activeAccountId).toBe(added.accountId)

  for (const [account, creds, err] of [
    [oauth('b'), { claudeAiOauth: { accessToken: 'tok-b' } }, 'already uses'],
    [
      { emailAddress: 'c@example.test', organizationUuid: 'org-c' },
      { claudeAiOauth: { accessToken: 'tok-c' } },
      'not a@example.test (Org A)'
    ],
    [oauth('a'), undefined, 'could not find the new credentials']
  ] as const) {
    nextLogin(account, creds)
    await expect(service.reauthenticateAccount('a')).rejects.toThrow(err)
  }
  await expect(service.finishSignIn({ accountId: 'a', runtime: 'host' })).rejects.toThrow(
    CLAUDE_SIGN_IN_NOT_FINISHED_MESSAGE
  )
  expect(readJson(join(home('a'), '.credentials.json'))).toEqual(origCreds)
  expect(
    readdirSync(join(root, 'claude-profiles', 'a')).filter((name) => name.startsWith('.reauth-'))
  ).toEqual([])

  nextLogin(
    { ...oauth('a'), organizationName: 'Org A2' },
    { claudeAiOauth: { accessToken: 'tok-a2' } }
  )
  await service.reauthenticateAccount('a')
  expect(readJson(join(home('a'), '.credentials.json'))).toEqual({
    claudeAiOauth: { accessToken: 'tok-a2' },
    mcpOAuth: { s1: { token: 'keep' } }
  })
  expect(readJson(join(home('a'), '.claude.json')).projects).toEqual({
    '/repo': { hasTrustDialogAccepted: true }
  })

  writeLogin(home('a'), oauth('b'), {
    claudeAiOauth: { accessToken: 'tok-b' },
    mcpOAuth: { leak: { token: 'b' } }
  })
  expect(service.listAccounts().accounts.find((e) => e.id === 'a')).toMatchObject({
    email: 'a@example.test',
    needsSignIn: true,
    mismatchedLogin: {
      email: 'b@example.test',
      organizationUuid: 'org-b',
      organizationName: 'Org B'
    }
  })
  expect(settings.claudeManagedAccounts.find((e) => e.id === 'a')?.email).toBe('a@example.test')
  await expect(service.selectAccount('a')).rejects.toThrow(CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE)
  expect(router.accountUsagePreparation('a')).toMatchObject({
    provenance: 'profile:unavailable',
    usageError: CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE
  })

  nextLogin(oauth('a'), { claudeAiOauth: { accessToken: 'tok-healed' } })
  await service.reauthenticateAccount('a')
  expect(readJson(join(home('a'), '.credentials.json'))).toEqual({
    claudeAiOauth: { accessToken: 'tok-healed' }
  })
})
