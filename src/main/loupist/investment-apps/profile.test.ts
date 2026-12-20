import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MCP_BRIDGE_ENV } from '../../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { investmentApps } from '../../../shared/loupist/investment-apps'
import { investmentSlotChoices } from '../../../shared/loupist/investment-profiles'
import type { McpServer } from '../../../shared/mcp-servers/mcp-servers'
import { mcpServerConnection } from '../../mcp-servers/mcp-server-connection'
import { setAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { BotToolServer } from '../../../shared/bot-tools'
import { removeTreeSync } from '../../../shared/file-write/windows-transient-lock-removal'
import { _resetSecretStoreForTests } from '../../../shared/secure-storage/secret-store'
import {
  botToolCredentialsPath,
  readBotToolCredential,
  useBotToolCredentialsRoot
} from '../../bots/bot-tool-credentials'
import {
  listedBotOwnTools,
  readBotToolServers,
  writeBotToolServers
} from '../../bots/bot-tools-file'
import { ownedSignInKey } from '../../bots/tool-oauth/bot-tool-owned-sign-in'
import { botToolRelay } from '../../bots/tool-relay/bot-tool-relay'
import { call, installFakeSealingStore } from '../../bots/tool-relay/bot-tool-relay.test-fixtures'
import { withTerminalMcpServers } from '../../mcp-servers/terminal/terminal-mcp-launch'
import {
  removeMcpServer,
  setMcpServerWorkspaces,
  setMcpAgentFileAllowed
} from '../../mcp-servers/mcp-host-list'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import { SessionMcpTools } from '../../mcp-servers/session-mcp-tools'
import { setMainHttpClient } from '../../network/http-client'
import { initOrcaProfilePaths } from '../../orca-profiles/profile-storage-paths'
import { addInvestmentApp, registerProfile } from './setup'

let root: string
const home = (botId: string) => ({
  botId,
  agent: 'pi' as const,
  folder: join(root, botId),
  signInFolder: join(root, botId, 'signin'),
  otherBotFolders: []
})
const key = 'K'.repeat(40)
const options = { environment: 'live', orders: false }
const dart = { provider: 'investment', id: 'dart', fields: { DART_API_KEY: key }, options }
const post = (url: string, headers?: Record<string, string>) =>
  call(url, {
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'disclosures', arguments: {} }
    })
  })
function http(server: BotToolServer) {
  if (!('url' in server)) {
    throw new Error('Unexpected transport')
  }
  return server
}
const launch = async (id: string) => {
  const bot = home(id)
  const tools = await SessionMcpTools.for(
    botToolRelay,
    { bot, agent: 'codex' },
    { own: await readBotToolServers(bot.folder) }
  )
  return http(tools.servers[0]!)
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'investment-profile-'))
  setAppEnvironment({
    getPath: () => root,
    getAppPath: () => root,
    getVersion: () => '0',
    isPackaged: () => true,
    getCliLauncherPath: () => null,
    onWillQuit: () => {},
    exit: () => {},
    getAppMetrics: () => []
  })
  initOrcaProfilePaths()
  useBotToolCredentialsRoot(join(root, 'creds'))
  installFakeSealingStore()
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url) =>
      Response.json({ status: '000', url, list: ['filing'], filings: { recent: { form: [] } } })
  })
})
afterEach(() => {
  botToolRelay.close()
  setMainHttpClient(null)
  useBotToolCredentialsRoot(null)
  _resetSecretStoreForTests()
  removeTreeSync(root)
})

it('reuses one sealed secret with independent project and bot revocation across real relay calls', async () => {
  const profile = await registerProfile(dart)
  const folder = mcpHostListFolder()
  const host = { folder, servers: await readBotToolServers(folder) }
  const profileCred = http(host.servers[0]!).credential!
  expect(readFileSync(botToolCredentialsPath(folder), 'utf8')).toContain('sealed:')
  const request = { ...dart, fields: {}, options: { ...options, profileId: profile.id } }
  const bot = home('first')
  const linked = await addInvestmentApp(bot, request, true)
  expect(linked.keyMissing).toBeUndefined()
  await addInvestmentApp(home('second'), request, true)
  const own = http((await readBotToolServers(bot.folder))[0]!)
  expect(readBotToolCredential(bot.folder, own.credential!)?.headers).toEqual({
    profile: profileCred
  })
  const project = await SessionMcpTools.for(
    botToolRelay,
    { bot: null, agent: 'codex', workspaceKey: 'repo' },
    { host }
  )
  expect(JSON.stringify([profile, linked, project, host, own])).not.toContain(key)
  const server = http(project.servers[0]!)
  const answer = await post(server.url, server.headers)
  expect(answer.status).toBe(200)
  expect(answer.body).toContain('filing')
  expect(answer.body).not.toContain(key)
  expect((await post(server.url.split('?')[0]!, server.headers)).status).toBe(403)
  const botTools = await SessionMcpTools.for(botToolRelay, { bot, agent: 'codex' }, { host })
  expect(botTools.servers).toEqual([])
  const first = await launch('first')
  expect((await post(server.url, first.headers)).status).not.toBe(200)
  await setMcpServerWorkspaces(profile.id, { later: false, on: [], off: [] })
  expect((await post(server.url, server.headers)).status).toBe(403)
  expect((await post(first.url, first.headers)).body).toContain('filing')
  await writeBotToolServers(bot.folder, [])
  expect((await post(first.url, first.headers)).body).not.toContain('filing')
  const second = await launch('second')
  expect((await post(second.url, second.headers)).body).toContain('filing')
  const replacement = await registerProfile({
    ...dart,
    replace: true,
    fields: { DART_API_KEY: 'A'.repeat(40) }
  })
  expect(replacement.id).toBe(profile.id)
  expect((await post(second.url, second.headers)).body).not.toContain('filing')
  const old = (await readBotToolServers(home('second').folder))[0]!
  expect((await listedBotOwnTools([old], home('second').folder))[0]?.keyMissing).toBe(true)
  await addInvestmentApp(home('second'), { ...request, replace: true }, true)
  const fresh = await launch('second')
  expect((await post(fresh.url, fresh.headers)).body).toContain('filing')
  await removeMcpServer(profile.id)
  expect((await post(fresh.url, fresh.headers)).body).not.toContain('filing')
})

it('bot registration defaults to no workspace access and refuses unsealable values', async () => {
  _resetSecretStoreForTests()
  await expect(registerProfile(dart)).rejects.toThrow(/keyring/)
  installFakeSealingStore()
  await addInvestmentApp(home('first'), dart, true)
  const { listMcpServers } = await import('../../mcp-servers/mcp-host-list')
  expect(await listMcpServers()).toMatchObject([
    { name: 'dart', workspaces: { later: false, on: [], off: [] } }
  ])
})

it('shares an OAuth key without giving a bot caller power to replace the profile login', async () => {
  const input = { ...dart, id: 'binance', fields: {} }
  const profile = await registerProfile(input)
  const bot = home('first')
  await addInvestmentApp(bot, { ...input, options: { ...options, profileId: profile.id } }, true)
  const key = await ownedSignInKey(mcpHostListFolder(), 'binance')
  expect(key).toBeTruthy()
  expect(await ownedSignInKey(bot.folder, 'binance')).toEqual(key)
  await expect(ownedSignInKey(bot.folder, 'binance', {})).rejects.toThrow()
  expect(await ownedSignInKey(bot.folder, 'binance', { allowLinked: true })).toEqual(key)
})

it('will not grant writes to projects, public-only profiles, or callers outside the desktop', async () => {
  const crypto = { ...dart, id: 'upbit', fields: {} }
  await expect(
    registerProfile({ ...crypto, options: { ...options, orders: true } })
  ).rejects.toThrow()
  setMainHttpClient({
    proxySession: () => null,
    fetch: async () => Response.json([{ market: 'KRW-BTC' }])
  })
  const profile = await registerProfile(crypto)
  const order = { ...crypto, options: { ...options, orders: true, profileId: profile.id } }
  await expect(addInvestmentApp(home('first'), order, true)).rejects.toThrow()
  await expect(addInvestmentApp(home('first'), order, false)).rejects.toThrow()
})

it('rejects caller-supplied workspace switches without a grant from that exact agent and launch scope', async () => {
  const profile = await registerProfile(dart)
  const folder = mcpHostListFolder()
  const host = { folder, servers: await readBotToolServers(folder) }
  const runtime = {
    bots: { enabled: () => false, list: () => [] },
    lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
  }
  const given = { id: profile.id, workspaceId: 'folder:one', agent: 'cursor' }
  const tools = await SessionMcpTools.for(
    botToolRelay,
    { bot: null, agent: 'cursor', workspaceKey: 'folder:one' },
    { host }
  )
  const managedGrants = tools.env[MCP_BRIDGE_ENV]
  expect(managedGrants).toBeTruthy()
  const terminal = async (isFreshLaunch: boolean) => {
    const env: Record<string, string> = {}
    await withTerminalMcpServers({
      launchAgent: 'cursor',
      command: 'cursor-agent',
      shell: 'posix',
      env,
      envToDelete: [],
      cwd: root,
      worktreeId: 'folder:one',
      connectionId: undefined,
      isFreshLaunch,
      codexHome: null
    })
    return env[MCP_BRIDGE_ENV]
  }
  expect(await terminal(true)).toBeUndefined()
  await setMcpAgentFileAllowed('cursor', true)
  expect(await terminal(false)).toBeUndefined()
  expect(await terminal(true)).toBe(managedGrants)
  expect(await mcpServerConnection(runtime, given)).toEqual({ on: false })
  expect(
    await mcpServerConnection(runtime, { ...given, managedGrants, workspaceId: 'folder:two' })
  ).toEqual({ on: false })
  expect(await mcpServerConnection(runtime, { ...given, managedGrants, agent: 'grok' })).toEqual({
    on: false
  })
  const valid = await mcpServerConnection(runtime, { ...given, managedGrants })
  expect(valid).toMatchObject({ on: true, url: http(tools.servers[0]!).url })
})

it('preselects only eligible public or already connected sources for a matching template slot', async () => {
  const profile = await registerProfile(dart)
  const visible = investmentApps('ko', false)
  const choices = (servers: McpServer[]) => investmentSlotChoices(visible, servers, 'filings', 'kr')
  expect(choices([]).some((c) => c.preselected)).toBe(false)
  expect(
    choices([profile])
      .filter((c) => c.preselected)
      .map((c) => c.profile?.id)
  ).toEqual([profile.id])
  expect(choices([{ ...profile, keyMissing: true }]).some((c) => c.preselected)).toBe(false)
  expect(choices([profile]).some((c) => c.app.id === 'sec')).toBe(false)
  const sec = await registerProfile({
    ...dart,
    id: 'sec',
    fields: { SEC_CONTACT: 'qa@example.com' }
  })
  const us = investmentSlotChoices(visible, [sec], 'filings', 'us')
  expect(us.filter((c) => c.preselected).map((c) => c.app.id)).toEqual(['sec'])
  const binance = await registerProfile({ ...dart, id: 'binance', fields: {} })
  const signed = { ...binance, signIn: { state: 'signed-in', limited: false } as const }
  const crypto = investmentSlotChoices(visible, [signed], 'crypto', 'crypto')
  expect(crypto.filter((c) => c.preselected).map((c) => c.app.id)).toEqual([
    'coingecko',
    'defillama-public',
    'binance-public'
  ])
  expect(crypto.find((c) => c.app.id === 'binance')?.profile?.id).toBe(binance.id)
  const earnings = await registerProfile({ ...dart, id: 'quartr', fields: {} })
  const selected = (state: McpServer) =>
    investmentSlotChoices(visible, [state], 'earnings', 'us')
      .filter((c) => c.preselected)
      .map((c) => c.app.id)
  expect(selected(earnings)).toEqual([])
  expect(selected({ ...earnings, signIn: { state: 'signed-in', limited: false } })).toEqual([
    'quartr'
  ])
})

it('installs public feeds without account credentials, profile setup or a network handshake', async () => {
  const bot = home('public')
  for (const id of ['coingecko', 'defillama-public', 'binance-public']) {
    await addInvestmentApp(
      bot,
      { provider: 'investment', id, options: { ...options, publicFeed: true }, fields: {} },
      true
    )
  }
  const stored = await readBotToolServers(bot.folder)
  const own = await listedBotOwnTools(stored, bot.folder)
  expect(own.map((tool) => [tool.name, tool.managed?.meta?.orders, !!tool.keyMissing])).toEqual([
    ['coingecko', false, false],
    ['defillama-public', false, false],
    ['binance-public', false, false]
  ])
  for (const entry of stored) {
    expect(readBotToolCredential(bot.folder, http(entry).credential!)?.headers).toEqual({})
  }
})
