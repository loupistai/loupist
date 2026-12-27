import { expect, it } from 'vitest'
import type { McpServer } from '../../../shared/mcp-servers/mcp-servers'
import { readBotToolCredential } from '../../bots/bot-tool-credentials'
import { readBotToolServers } from '../../bots/bot-tools-file'
import { botToolRelay } from '../../bots/tool-relay/bot-tool-relay'
import { call } from '../../bots/tool-relay/bot-tool-relay.test-fixtures'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import { SessionMcpTools } from '../../mcp-servers/session-mcp-tools'
import { setMainHttpClient } from '../../network/http-client'
import { bindInvestmentAudience } from './index'
import { asRuntime, asStub } from '../../bots/bot-finished-chat-close.test-fixture'
import { investmentAudience } from './audience'
import { addInvestmentApp, parseSetup, registerProfile } from './setup'
import { home, options, dart, http, installInvestmentProfileFixture } from './profile.test-fixture'

installInvestmentProfileFixture()

it('serves paper quotes for owner bot and project grants independently of journal delivery and rechecks the recipient', async () => {
  const { makeBot, botLoc, HOME, TASK_CHAT } =
    await import('../../bots/bot-finished-chat-close.test-fixture')
  const { getStructuredAgentSessionHost, setStructuredAgentSessionHost } =
    await import('../../native-chat/agent-session-wire/host/structured-agent-session-registry')
  const prior = getStructuredAgentSessionHost()
  const bot = { ...makeBot(), hostMcpServers: true }
  let external = false
  let teammate = false
  const runtime = asRuntime({
    bots: { enabled: () => true, list: () => [bot] },
    getExternalConversationSeam: () => ({ replyTarget: () => (external ? {} : null) }),
    teammateChatTabSessionIds: () => new Set(),
    chatTabPersonOf: () => (teammate ? 'no-one' : 'owner')
  })
  // Queued follow-ups can have no person submission. This host has no readable journal.
  setStructuredAgentSessionHost(
    asStub({
      deps: {
        store: {
          getConversation: (id: string) => ({
            location: id === HOME ? botLoc() : botLoc('folder:project')
          })
        }
      }
    })
  )
  try {
    bindInvestmentAudience(investmentAudience(asStub({ core: { runtime } }), () => true))
    setMainHttpClient({
      proxySession: () => null,
      fetch: async (url) => {
        const endpoint = new URL(url)
        if (endpoint.origin !== 'https://openapivts.koreainvestment.com:29443') {
          throw new Error('Unexpected KIS request')
        }
        if (endpoint.pathname === '/oauth2/tokenP') {
          return Response.json({ access_token: 'paper-token', expires_in: 3600 })
        }
        if (!endpoint.pathname.endsWith('/inquire-price')) {
          throw new Error('Unexpected KIS request')
        }
        return Response.json({ rt_cd: '0', output: { stck_prpr: '70400' } })
      }
    })
    const kis = {
      ...dart,
      id: 'kis',
      options: { environment: 'paper', orders: false },
      fields: { KIS_APP_KEY: 'paper-client', KIS_APP_SECRET: 'never-show-this' }
    }
    const profile = await registerProfile(kis)
    const folder = mcpHostListFolder()
    const host = { folder, servers: await readBotToolServers(folder) }
    const direct = { ...home(bot.id), sessionId: HOME }
    const launchQuote = async (agent: string, source: 'inherited' | 'project' | 'direct') => {
      const project = source === 'project'
      const own = source === 'direct' ? await readBotToolServers(direct.folder) : undefined
      const tools = await SessionMcpTools.for(
        botToolRelay,
        {
          bot: project ? null : direct,
          agent,
          sessionId: project ? TASK_CHAT : HOME,
          workspaceKey: project ? 'folder:project' : botLoc().workspaceId
        },
        { host, own }
      )
      const { url, headers } = http(tools.servers[0]!)
      const authorization = headers!.authorization.replace(
        /\$\{(\w+)\}/g,
        (_, name: string) => tools.env[name]!
      )
      return () =>
        call(url, {
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'quote', arguments: { symbol: '005930' } }
          })
        })
    }
    const inherited = await launchQuote('codex', 'inherited')
    const project = await launchQuote('claude', 'project')
    await addInvestmentApp(
      direct,
      { ...kis, fields: {}, options: { ...kis.options, profileId: profile.id } },
      true
    )
    const own = await launchQuote('antigravity', 'direct')
    for (const invoke of [inherited, project, own, await launchQuote('gemini', 'direct')]) {
      const result = await invoke()
      expect(result.status).toBe(200)
      expect(result.body).toContain('70400')
      expect(result.body).not.toContain('never-show-this')
      expect(result.body).not.toContain('paper-token')
    }
    external = true
    expect((await own()).status).toBe(403)
    external = false
    teammate = true
    expect((await project()).status).toBe(403)
    teammate = false
    bot.hostMcpServers = false
    expect((await inherited()).status).toBe(403)
    expect((await own()).status).toBe(200)
    Object.assign(bot, { telegramMirror: true })
    expect((await own()).status).toBe(403)
  } finally {
    setStructuredAgentSessionHost(prior)
  }
})

it('retains only explicitly selected sealed fields on a verified profile edit and rejects stale or mismatched saves', async () => {
  const folder = mcpHostListFolder()
  const toss = {
    ...dart,
    id: 'toss',
    fields: { TOSS_CLIENT_ID: 'new-client', TOSS_CLIENT_SECRET: 'hidden-secret' }
  }
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url, init) => {
      const endpoint = new URL(url)
      if (endpoint.pathname.endsWith('/token')) {
        return Response.json({ access_token: 'test-token', expires_in: 3600 })
      }
      const account = new Headers(init?.headers).get('X-Tossinvest-Account')
      if (endpoint.pathname.endsWith('/prices') && account === null) {
        return Response.json({ result: [{ symbol: '005930', currency: 'KRW' }] })
      }
      if (endpoint.pathname.endsWith('/holdings') && account === '123456') {
        return Response.json({ result: [] })
      }
      return new Response(null, { status: 403 })
    }
  })
  const scope = { later: false, on: ['folder:one'], off: [] }
  const initial = await registerProfile(toss, scope)
  const edit = (p: McpServer) => ({
    ...options,
    editId: p.id,
    revision: String(p.managed?.meta?.revision)
  })
  expect(initial.managed?.meta?.account).toBe(false)
  const addAccount = {
    ...toss,
    replace: true,
    fields: { TOSS_ACCOUNT: ' 123456 ' },
    options: { ...edit(initial), orders: true, keepKeys: true }
  }
  await expect(registerProfile({ ...addAccount, id: 'kis' })).rejects.toThrow('INVESTMENT_STALE')
  await expect(registerProfile({ ...addAccount, fields: {} })).rejects.toThrow('INVESTMENT_ACCOUNT')
  await expect(
    registerProfile({ ...addAccount, fields: { TOSS_ACCOUNT: '123455' } })
  ).rejects.toThrow('INVESTMENT_ACCESS')
  const saved = await registerProfile(addAccount)
  expect(saved).toMatchObject({
    id: initial.id,
    workspaces: scope,
    managed: { meta: { orders: true, account: true } }
  })
  expect(saved.managed?.meta?.revision).not.toBe(initial.managed?.meta?.revision)
  await expect(registerProfile(addAccount)).rejects.toThrow('INVESTMENT_STALE')
  await expect(
    addInvestmentApp(
      home('stale-picker'),
      {
        ...toss,
        fields: {},
        options: {
          ...options,
          profileId: initial.id,
          revision: String(initial.managed?.meta?.revision),
          orders: true
        }
      },
      true
    )
  ).rejects.toThrow('INVESTMENT_STALE')
  const keys = { ...toss.fields, TOSS_CLIENT_SECRET: 'new-hidden-secret' }
  const updated = await registerProfile({
    ...toss,
    replace: true,
    fields: keys,
    options: { ...edit(saved), keepAccount: true }
  })
  expect(updated.managed?.meta?.orders).toBe(false)
  const server = http((await readBotToolServers(folder))[0]!)
  expect(readBotToolCredential(folder, server.credential!)?.headers).toEqual({
    ...keys,
    TOSS_ACCOUNT: '123456'
  })
  const visible = JSON.stringify([initial, saved, updated])
  expect(visible).not.toMatch(/hidden-secret|new-client|investment_profile_/)
  expect(visible).not.toContain('"123456"')
  const cleared = await registerProfile({
    ...toss,
    replace: true,
    fields: {},
    options: { ...edit(updated), keepKeys: true }
  })
  expect(cleared.managed?.meta?.account).toBe(false)
})

it('accepts a KOSDAQ-only KRX key and normalizes pasted identifiers without changing secret case', async () => {
  const krx = { ...dart, id: 'krx', fields: { KRX_API_KEY: '  MixedCaseKey  ' } }
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url, init) =>
      new URL(url).pathname.endsWith('/ksq_bydd_trd') &&
      new Headers(init?.headers).get('AUTH_KEY') === 'MixedCaseKey'
        ? Response.json({ OutBlock_1: [{ ISU_CD: '0101N0' }] })
        : new Response(null, { status: 403 })
  })
  expect((await registerProfile(krx)).keyMissing).toBeUndefined()
  expect(
    parseSetup({ ...dart, id: 'fred', fields: { FRED_API_KEY: 'A'.repeat(32) } }).fields
      .FRED_API_KEY
  ).toBe('a'.repeat(32))
  expect(() =>
    parseSetup({
      ...dart,
      id: 'upbit',
      fields: { UPBIT_ACCESS_KEY: 'key', UPBIT_SECRET_KEY: '  ' }
    })
  ).toThrow()
})
