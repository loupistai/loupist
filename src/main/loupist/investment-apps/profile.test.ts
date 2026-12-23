import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MCP_BRIDGE_ENV } from '../../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { investmentApps } from '../../../shared/loupist/investment-apps'
import {
  botHostCandidates,
  investmentSlotChoices
} from '../../../shared/loupist/investment-profiles'
import type { McpServer } from '../../../shared/mcp-servers/mcp-servers'
import { mcpServerConnection } from '../../mcp-servers/mcp-server-connection'
import { setAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { BotToolServer } from '../../../shared/bot-tools'
import { removeTreeSync } from '../../../shared/file-write/windows-transient-lock-removal'
import {
  _resetSecretStoreForTests,
  getSecretStore,
  setSecretStore
} from '../../../shared/secure-storage/secret-store'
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
import { bindInvestmentAudience } from './index'
import { asRuntime, asStub } from '../../bots/bot-finished-chat-close.test-fixture'
import { botToolsPath } from '../../bots/bot-tools-path'
import { investmentGrants } from './grants'
import { privateRecipient, privateAutomation } from './audience'
import { addInvestmentApp, parseSetup, matchingReadAccount, registerProfile } from './setup'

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
const post = (url: string, headers?: Record<string, string>, method = 'tools/call') =>
  call(url, {
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      ...(method === 'tools/call' ? { params: { name: 'disclosures', arguments: {} } } : {})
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
    { bot: { ...bot, sessionId: `private-${id}` }, agent: 'codex' },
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
  bindInvestmentAudience(async (bot, session) =>
    !session ? bot : session === `private-${bot}` ? session : undefined
  )
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url) =>
      Response.json({ status: '000', url, list: ['filing'], filings: { recent: { form: [] } } })
  })
})
afterEach(() => {
  bindInvestmentAudience()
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
  const inherit = (sessionId: string) =>
    SessionMcpTools.for(
      botToolRelay,
      { bot: { ...bot, sessionId }, agent: 'codex', workspaceKey: 'repo' },
      { host }
    )
  const inherited = http((await inherit('private-first')).servers[0]!)
  expect((await post(inherited.url, inherited.headers)).body).toContain('filing')
  expect((await post(inherited.url, server.headers)).status).toBe(403)
  expect((await inherit('shared-first')).servers).toEqual([])
  const check = await SessionMcpTools.for(botToolRelay, { bot, agent: 'codex' }, { own: [own] })
  const probe = http(check.servers[0]!)
  expect((await post(probe.url, probe.headers, 'initialize')).status).toBe(200)
  expect((await post(probe.url, probe.headers, 'tools/list')).status).toBe(200)
  expect((await post(probe.url, probe.headers)).status).toBe(403)
  expect((await post(probe.url.split('?')[0]!, probe.headers, 'tools/list')).status).toBe(403)
  const first = await launch('first')
  expect((await post(server.url, first.headers)).status).not.toBe(200)
  const current = http((await inherit('private-first')).servers[0]!)
  expect((await post(current.url, current.headers)).status).toBe(200)
  await setMcpServerWorkspaces(profile.id, { later: false, on: [], off: [] })
  expect((await post(server.url, server.headers)).status).toBe(403)
  expect((await post(current.url, current.headers)).status).toBe(403)
  expect((await post(first.url, first.headers)).body).toContain('filing')
  expect((await post(first.url.split('?')[0]!, first.headers)).status).toBe(403)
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

it('accepts an empty OpenDART day and seals the verified key for reuse', async () => {
  setMainHttpClient({
    proxySession: () => null,
    fetch: async () => Response.json({ status: '013', message: '조회된 데이타가 없습니다.' })
  })
  const profile = await registerProfile(dart)
  expect(profile.keyMissing).toBeUndefined()
  const folder = mcpHostListFolder()
  const saved = http((await readBotToolServers(folder))[0]!)
  expect(readBotToolCredential(folder, saved.credential!)?.headers).toEqual({ DART_API_KEY: key })
  expect(readFileSync(botToolCredentialsPath(folder), 'utf8')).toContain('sealed:')
})

it.each([
  ['010', 'INVESTMENT_AUTH'],
  ['011', 'INVESTMENT_AUTH'],
  ['012', 'INVESTMENT_ACCESS'],
  ['020', 'INVESTMENT_QUOTA'],
  ['800', 'INVESTMENT_SERVICE'],
  ['901', 'INVESTMENT_AUTH'],
  ['unexpected', 'INVESTMENT_VERIFY']
])(
  'reports OpenDART status %s without disclosing the query or saving a profile',
  async (status, reason) => {
    setMainHttpClient({
      proxySession: () => null,
      fetch: async (url) => Response.json({ status, message: url })
    })
    await expect(registerProfile(dart)).rejects.toMatchObject({ message: reason })
    expect(await readBotToolServers(mcpHostListFolder())).toEqual([])
  }
)

it('recognizes credential rejections in provider responses even when the HTTP status varies', async () => {
  const failed = async (
    id: string,
    fields: Record<string, string>,
    status: number,
    body: unknown
  ) => {
    setMainHttpClient({
      proxySession: () => null,
      fetch: async () => Response.json(body, { status })
    })
    await expect(registerProfile({ ...dart, id, fields })).rejects.toMatchObject({
      message: 'INVESTMENT_AUTH'
    })
  }
  await failed('ecos', { ECOS_API_KEY: key }, 200, {
    RESULT: { CODE: 'INFO-100', MESSAGE: '인증키가 유효하지 않습니다.' }
  })
  await failed('krx', { KRX_API_KEY: key }, 401, { respCode: '401', respMsg: 'Unauthorized Key' })
  await failed('fred', { FRED_API_KEY: 'a'.repeat(32) }, 400, {
    error_code: 400,
    error_message: 'Bad Request.  The value for variable api_key is not registered.'
  })
  expect(await readBotToolServers(mcpHostListFolder())).toEqual([])
})

it('redacts connection and keyring failures and leaves the previous credential intact', async () => {
  await registerProfile(dart)
  const path = botToolCredentialsPath(mcpHostListFolder())
  const before = readFileSync(path)
  const replace = { ...dart, replace: true }
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url) => {
      throw new Error(url)
    }
  })
  await expect(registerProfile(replace)).rejects.toMatchObject({ message: 'INVESTMENT_NETWORK' })
  setMainHttpClient({
    proxySession: () => null,
    fetch: async () => Response.json({ status: '013' })
  })
  setSecretStore({
    ...getSecretStore(),
    encryptString: (value) => {
      throw new Error(value)
    }
  })
  await expect(registerProfile(replace)).rejects.toMatchObject({ message: 'INVESTMENT_KEYRING' })
  const after = readFileSync(path)
  expect(after.length).toBe(before.length)
  expect(after.equals(before)).toBe(true)
})

it('refuses unsealable values and uses the normal workspace defaults when saving from a bot', async () => {
  _resetSecretStoreForTests()
  await expect(registerProfile(dart)).rejects.toMatchObject({ message: 'INVESTMENT_KEYRING' })
  installFakeSealingStore()
  bindInvestmentAudience(async (bot, session) =>
    !session ? bot : session === `private-${bot}` ? session : undefined
  )
  await addInvestmentApp(home('first'), dart, true)
  const { listMcpServers } = await import('../../mcp-servers/mcp-host-list')
  expect(await listMcpServers()).toMatchObject([
    { name: 'dart', workspaces: { later: true, on: [], off: [] } }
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

it('cannot grant orders for public-only profiles or through a non-desktop caller', async () => {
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

it('reports remote MCP setup failures without exposing the API key or saving the connection', async () => {
  const input = { ...dart, id: 'eodhd', fields: { EODHD_API_KEY: key } }
  for (const [status, message] of [
    [403, 'INVESTMENT_ACCESS'],
    [503, 'INVESTMENT_SERVICE'],
    [0, 'INVESTMENT_NETWORK'],
    [401, 'INVESTMENT_AUTH'],
    [429, 'INVESTMENT_QUOTA']
  ] as const) {
    setMainHttpClient({
      proxySession: () => null,
      fetch: async (url) => {
        if (!status) {
          throw new Error(url)
        }
        return new Response(url, { status })
      }
    })
    await expect(registerProfile(input)).rejects.toMatchObject({ message })
  }
  expect(await readBotToolServers(mcpHostListFolder())).toEqual([])
})

it('limits a reviewed rotation to the selected local private reads and rejects stale reviews', async () => {
  const { makeTestBot } = await import('../../../shared/bots/bot.test-fixture')
  const { botHomeFolder } = await import('../../bots/bot-home')
  const bots = ['first', 'second'].map((id) =>
    makeTestBot({ id, folder: id, agent: 'pi', chatSessionId: `private-${id}` })
  )
  expect(privateRecipient(bots[0], 'private-first')).toBe(true)
  expect(privateRecipient(asStub({ ...bots[0], hostId: 'runtime:other' }), 'private-first')).toBe(
    false
  )
  expect(privateRecipient({ ...bots[0], telegramMirror: true }, 'private-first')).toBe(false)
  expect(privateRecipient(bots[0], 'bot-group-member-first')).toBe(false)
  const kis = {
    ...dart,
    id: 'kis',
    fields: { KIS_ACCOUNT: '1234567801', KIS_APP_SECRET: 'secret', KIS_APP_KEY: 'key' }
  }
  const { c } = parseSetup(kis)
  expect(
    matchingReadAccount(
      c,
      kis.fields,
      parseSetup({ ...kis, fields: { ...kis.fields, KIS_APP_KEY: 'new' } })
    )
  ).toBe(true)
  expect(
    matchingReadAccount(
      c,
      kis.fields,
      parseSetup({ ...kis, fields: { ...kis.fields, KIS_ACCOUNT: '9876543201' } })
    )
  ).toBe(false)
  expect(
    matchingReadAccount(
      c,
      kis.fields,
      parseSetup({ ...kis, options: { ...options, environment: 'paper' } })
    )
  ).toBe(false)
  expect(
    matchingReadAccount(
      c,
      kis.fields,
      parseSetup({ ...kis, options: { ...options, orders: true } })
    )
  ).toBe(false)
  const { id: profileId } = await registerProfile(dart, { later: false, on: [], off: [] })
  const folder = {
    id: 'pricing',
    folderPath: join(root, 'prices'),
    createdAt: 2,
    projectGroupId: 'markets'
  }
  const workspace = 'folder:pricing'
  const store = asStub<Parameters<typeof investmentGrants>[1]>({
    getBots: () => bots,
    getFolderWorkspace: () => folder,
    getProjectGroups: () => [{ id: 'markets', parentPath: root }]
  })
  const runtime = asRuntime({
    bots: { list: () => bots },
    notifyMcpServersChanged: () => {},
    resolveTerminalWorkspaceLaunchScope: async () => ({
      id: workspace,
      path: folder.folderPath,
      folderWorkspace: folder
    })
  })
  const { resolveWatchOwner } = await import('../watchlist-owner')
  const { fingerprint } = await resolveWatchOwner(runtime, store, 'id:folder:pricing')
  bots[0].investmentSource = { workspace, fingerprint, selectedAt: 1 }
  const run = (apply?: unknown) =>
    investmentGrants(runtime, store, { profileId, apply }, () => true, new AbortController().signal)
  const initial = await run()
  expect(botHomeFolder(bots[0]).startsWith(root)).toBe(true)
  const next = await run({
    review: initial.review,
    bots: ['first', 'second'],
    workspaces: ['first']
  })
  expect(next.workspaces).toEqual({ later: false, on: ['folder:pricing'], off: [] })
  expect(next.bots[0].enabled).toBe(true)
  expect(next.bots.map((b) => b.linked)).toEqual([true, true])
  const rotate = { ...dart, replace: true, fields: { DART_API_KEY: 'A'.repeat(40) } }
  await expect(
    run({ review: initial.review, bots: ['first'], workspaces: [], rotate })
  ).rejects.toThrow('stale')
  const renewed = await run({ review: next.review, bots: ['first'], workspaces: [], rotate })
  expect(renewed.bots).toMatchObject([
    { id: 'first', linked: true },
    { id: 'second', linked: false, eligible: false, issue: 'stale' }
  ])
  const links = await Promise.all(
    bots.map(async (bot) => {
      const folder = botHomeFolder(bot)
      return (await listedBotOwnTools(await readBotToolServers(folder), folder))[0]?.keyMissing
    })
  )
  expect(links).toEqual([undefined, true])
  expect(JSON.stringify(renewed)).not.toContain('A'.repeat(40))
  const apply = { review: renewed.review, bots: ['second'], workspaces: [] }
  await expect(run(apply)).rejects.toThrow()
  const restored = await run({ ...apply, reconnect: 'second' })
  expect(restored.bots[1]).toMatchObject({ linked: true, orders: false })
  const collision = makeTestBot({ id: 'third', folder: 'third', agent: 'pi' })
  bots.push(collision)
  await writeBotToolServers(botHomeFolder(collision), [
    { name: 'dart', command: 'custom', args: [] }
  ])
  writeFileSync(botToolsPath(botHomeFolder(bots[0])), '{')
  expect((await run()).bots).toMatchObject([
    { id: 'first', issue: 'unavailable', eligible: false },
    { id: 'second', linked: true },
    { id: 'third', issue: 'collision', eligible: false }
  ])
})

it('requires a matching nonexternal run and a still-private automation target', async () => {
  const { makeTestBot } = await import('../../../shared/bots/bot.test-fixture')
  const bot = makeTestBot()
  const run = {
    id: 'r',
    trigger: 'scheduled',
    automationId: 'a',
    chatSessionId: 's',
    status: 'dispatched'
  }
  const allowed = (extra = {}, resultsTo = 'chat') =>
    privateAutomation(
      asRuntime({
        listAutomationRuns: () => [{ ...run, ...extra }],
        requireStore: () => ({
          listAutomations: () => [{ id: 'a', bot: { botId: bot.id, resultsTo } }]
        })
      }),
      bot,
      's',
      'r'
    )
  expect(allowed()).toBe(true)
  expect(allowed({ status: 'completed' })).toBe(false)
  expect(allowed({ id: 'new' })).toBe(false)
  expect(allowed({ trigger: 'event', event: { source: 'webhook' } })).toBe(false)
  expect(allowed({}, 'channel')).toBe(false)
})

it('limits managed host candidates to private bots and respects both agent spellings', async () => {
  const { makeTestBot } = await import('../../../shared/bots/bot.test-fixture')
  const bot = makeTestBot({ agent: 'opencode2' })
  const profile = await registerProfile(dart)
  const custom = { ...profile, name: 'custom', managed: undefined }
  expect(botHostCandidates([profile], { ...bot, telegramMirror: true })).toEqual({
    count: 0,
    allowed: []
  })
  const preview = botHostCandidates(
    [
      profile,
      custom,
      { ...custom, agentsOff: ['opencode'] },
      { ...custom, agentsOff: ['opencode2'] }
    ],
    bot
  )
  expect(preview.allowed.map((s) => s.name)).toEqual(['dart', 'custom'])
})

it('separates local denials, expired launches and provider failures without exposing the request', async () => {
  const bot = home('denied')
  bindInvestmentAudience(async () => undefined)
  await expect(addInvestmentApp(bot, dart, true)).rejects.toThrow('INVESTMENT_AUDIENCE')
  expect(await readBotToolServers(mcpHostListFolder())).toEqual([])
  let allowed = true
  bindInvestmentAudience(async (id, session) => (allowed ? (session ?? id) : undefined))
  await addInvestmentApp(bot, dart, true)
  const own = http((await readBotToolServers(bot.folder))[0]!)
  const server = await launch(bot.botId)
  const last = () => botToolRelay.lastProblem(bot.folder, own.credential!)
  allowed = false
  expect((await post(server.url, server.headers)).status).toBe(403)
  expect(last()).toContain('direct owner chat')
  allowed = true
  await post(server.url.split('?')[0]!, server.headers)
  expect(last()).toContain('expired')
  for (const [status, reason] of [
    [401, 'credentials'],
    [403, 'IP addresses'],
    [503, 'provider'],
    [0, 'network']
  ] as const) {
    setMainHttpClient({
      proxySession: () => null,
      fetch: async (url) => {
        if (!status) {
          throw new Error(String(url))
        }
        return new Response(String(url), { status })
      }
    })
    const result = await post(server.url, server.headers)
    expect(result.status).toBe(200)
    expect(result.body).toContain(reason)
    expect(last()).toContain(reason)
    expect(result.body + last()).not.toMatch(/https?:|K{40}/)
  }
  await post(server.url, server.headers, 'tools/list')
  expect(last()).toContain('network')
})

it.each(['paper', 'live'])(
  'keeps %s stock quote profiles separate from account access',
  async (environment) => {
    for (const id of ['kis', 'kiwoom']) {
      const kis = id === 'kis'
      const fields: Record<string, string> = kis
        ? { KIS_APP_KEY: 'kis-quote', KIS_APP_SECRET: 'secret' }
        : { KIWOOM_APP_KEY: 'kiwoom-quote', KIWOOM_SECRET_KEY: 'secret' }
      setMainHttpClient({
        proxySession: () => null,
        fetch: async (url, init) => {
          const { pathname, hostname, searchParams } = new URL(url)
          const paper = environment === 'paper'
          if (
            kis &&
            hostname === (paper ? 'openapivts.koreainvestment.com' : 'openapi.koreainvestment.com')
          ) {
            if (pathname === '/oauth2/tokenP') {
              return Response.json({ access_token: 'token', expires_in: 3600 })
            }
            if (pathname.endsWith('/inquire-price') && !searchParams.has('CANO')) {
              return Response.json({ rt_cd: '0', output: { price: '70100' } })
            }
          }
          if (!kis && hostname === (paper ? 'mockapi.kiwoom.com' : 'api.kiwoom.com')) {
            if (pathname === '/oauth2/token') {
              return Response.json({ token: 'token', expires_in: 3600 })
            }
            if (
              pathname === '/api/dostk/stkinfo' &&
              new Headers(init?.headers).get('api-id') === 'ka10001'
            ) {
              return Response.json({ return_code: 0, price: '70100' })
            }
          }
          throw new Error('Unexpected broker request')
        }
      })
      const input = { provider: 'investment', id, fields, options: { environment, orders: false } }
      const profile = await registerProfile(input)
      expect(profile.managed?.meta?.account).toBe(false)
      const bot = home(id)
      const link = { ...input, fields: {}, options: { ...input.options, profileId: profile.id } }
      const linked = await addInvestmentApp(bot, link, true)
      expect(linked.managed?.meta?.account).toBe(false)
      const { url, headers } = await launch(id)
      const listed = await post(url, headers, 'tools/list')
      expect(JSON.parse(listed.body).result.tools).toMatchObject([{ name: 'quote' }])
      const invoke = async (name: string) =>
        call(url, {
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: name === 'quote' ? { symbol: '005930' } : {} }
          })
        })
      expect((await invoke('quote')).body).toContain('70100')
      for (const name of ['account', 'limit_order']) {
        expect(JSON.parse((await invoke(name)).body).error.message).toMatch(/account number/i)
      }
      expect(() => parseSetup({ ...input, options: { environment, orders: true } })).toThrow()
      await expect(
        addInvestmentApp(
          home('other'),
          {
            ...link,
            options: { ...link.options, orders: true }
          },
          true
        )
      ).rejects.toThrow()
    }
  }
)

it('normalizes stock accounts before sealing and never guesses a Kiwoom suffix', () => {
  const kis = (account: string) =>
    parseSetup({
      provider: 'investment',
      id: 'kis',
      options,
      fields: { KIS_APP_KEY: 'app', KIS_APP_SECRET: 'secret', KIS_ACCOUNT: account }
    })
  const kiwoom = (account: string) =>
    parseSetup({
      provider: 'investment',
      id: 'kiwoom',
      options,
      fields: { KIWOOM_APP_KEY: 'app', KIWOOM_SECRET_KEY: 'secret', KIWOOM_ACCOUNT: account }
    })
  expect(kis(' 5012 3456 ').fields.KIS_ACCOUNT).toBe('5012345601')
  expect(kis('00123456 - 02').fields.KIS_ACCOUNT).toBe('0012345602')
  expect(kis('5012345601').fields.KIS_ACCOUNT).toBe('5012345601')
  expect(kiwoom(' 0123-4567-89 ').fields.KIWOOM_ACCOUNT).toBe('0123456789')
  expect(() => kiwoom('50123456')).toThrow()
  for (const account of ['50123456-', '50123456--01', '50123456-1', '50123456O1', '50123456011']) {
    expect(() => kis(account)).toThrow()
    expect(() => kiwoom(account)).toThrow()
  }
})

it('binds order-enabled profiles to owner sessions and lets direct read-only links override them', async () => {
  const toss = {
    provider: 'investment',
    id: 'toss',
    options: { ...options, orders: true },
    fields: { TOSS_CLIENT_ID: 'order-client', TOSS_CLIENT_SECRET: 'secret', TOSS_ACCOUNT: '1' }
  }
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url) =>
      Response.json(
        String(url).endsWith('/token') ? { access_token: 'tok', expires_in: 3600 } : { result: [] }
      )
  })
  let privateChat = true
  bindInvestmentAudience(async (owner, session) =>
    !session ? owner : privateChat && session !== 'external' ? session : undefined
  )
  const profile = await registerProfile(toss)
  const folder = mcpHostListFolder()
  const host = { folder, servers: await readBotToolServers(folder) }
  const bot = { ...home('private'), sessionId: 'private-bot' }
  const scope = { agent: 'codex', workspaceKey: 'repo' }
  const listed = async (tool: BotToolServer) => {
    const { url, headers } = http(tool)
    return post(url, headers, 'tools/list')
  }
  const project = await SessionMcpTools.for(
    botToolRelay,
    { ...scope, bot: null, sessionId: 'owner' },
    { host }
  )
  const inherited = await SessionMcpTools.for(botToolRelay, { ...scope, bot }, { host })
  const external = await SessionMcpTools.for(
    botToolRelay,
    { ...scope, bot: null, sessionId: 'external' },
    { host }
  )
  expect(external.servers).toEqual([])
  expect((await listed(project.servers[0]!)).body).toContain('limit_order')
  expect((await listed(inherited.servers[0]!)).body).toContain('limit_order')
  await addInvestmentApp(
    bot,
    { ...toss, fields: {}, options: { ...options, profileId: profile.id } },
    true
  )
  const own = await readBotToolServers(bot.folder)
  const override = await SessionMcpTools.for(botToolRelay, { ...scope, bot }, { own, host })
  expect(override.servers).toHaveLength(1)
  const reads = await listed(override.servers[0]!)
  expect(reads.body).toContain('account')
  expect(reads.body).not.toContain('limit_order')
  privateChat = false
  expect((await listed(project.servers[0]!)).status).toBe(403)
  expect((await listed(inherited.servers[0]!)).status).toBe(403)
})
