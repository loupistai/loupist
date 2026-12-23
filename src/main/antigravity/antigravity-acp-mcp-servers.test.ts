import { describe, expect, it } from 'vitest'
import type { McpServer } from '../acp/generated/acp-protocol.generated'
import { acpLaunchServers } from '../bots/bot-tools-acp'
import { bindInvestmentAudience } from '../loupist/investment-apps'
import { SessionMcpTools } from '../mcp-servers/session-mcp-tools'
import { AGY_CONVERSATION_BACKEND } from './agy-conversation-backend'
import {
  scopeAntigravityAcpMcpServerName,
  scopeAntigravityAcpMcpServers,
  wrapAntigravityAcpMcpServers
} from './antigravity-acp-mcp-servers'

const stdioServer = (name: string, secret: string): McpServer => ({
  name,
  command: 'node',
  args: ['correspondence.js'],
  env: [{ name: 'API_KEY', value: secret }]
})

const relayedHttpServer = (name: string, port: number, path: string, token: string): McpServer => ({
  type: 'http',
  name,
  url: `http://127.0.0.1:${port}${path}`,
  headers: [{ name: 'authorization', value: `Bearer ${token}` }]
})

describe('Antigravity ACP MCP server isolation scoping', () => {
  it.each(['bot', 'host'])(
    'resumes a %s connector across grant rotation only in the same chat and configuration',
    async (source) => {
      const relay = { grant: async () => ({ origin: 'http://127.0.0.1:51001', token: 'token' }) }
      const launch = async (sessionId: string, id = 'abcdefghijklmnop') => {
        const agent = 'antigravity'
        const bot = { botId: 'scout', folder: '/tmp/scout', sessionId }
        const dart = {
          name: 'dart',
          url: 'https://dart.investment.invalid/live/read',
          transport: 'http' as const,
          credential: `investment_${source === 'bot' ? 'link' : 'profile'}_${id}`
        }
        const tools = await SessionMcpTools.for(
          relay,
          { agent, bot, workspaceKey: 'workspace' },
          source === 'bot' ? { own: [dart] } : { host: { folder: '/tmp/host', servers: [dart] } }
        )
        return acpLaunchServers(tools, [], false, false, { agent, dataDirectory: '/tmp' })
      }
      const backend = AGY_CONVERSATION_BACKEND
      try {
        bindInvestmentAudience(async (owner) => owner)
        const first = await launch('chat')
        const cursor = backend.record(first, {})
        bindInvestmentAudience(async (owner) => owner)
        const next = await launch('chat')
        expect(next.mcpServers).toHaveLength(1)
        const [before] = first.mcpServers
        const [after] = next.mcpServers
        expect('url' in before! && before.url).not.toBe('url' in after! && after.url)
        expect(backend.replacementReasonBeforeResume?.(cursor, next)).toBeUndefined()
        for (const changed of [
          await launch('other'),
          await launch('chat', 'ponmlkjihgfedcba'),
          { mcpServers: [] }
        ]) {
          expect(backend.replacementReasonBeforeResume?.(cursor, changed)).toBe(
            'mcp-servers-changed'
          )
        }
      } finally {
        bindInvestmentAudience()
      }
    }
  )

  it('never registers un-suffixed names and isolates same-named servers across bots, host list, and configs', async () => {
    const botAStdio = stdioServer('correspondence', 'secret-a')
    const botBStdio = stdioServer('correspondence', 'secret-b')
    const botAClone = stdioServer('correspondence', 'secret-a')
    const botARelay = relayedHttpServer(
      'correspondence',
      51001,
      '/bot-tools/cred1234/mcp?normalize=array-items',
      'tok-a'
    )
    const botBRelay = relayedHttpServer(
      'correspondence',
      51001,
      '/mcp-servers/shared99/mcp?normalize=array-items',
      'tok-b'
    )
    const hostRelay = relayedHttpServer(
      'correspondence',
      51001,
      '/mcp-servers/shared99/mcp?normalize=array-items',
      'tok-host'
    )

    const [scopedA] = await wrapAntigravityAcpMcpServers('antigravity', [botAStdio], '/tmp', {
      launcher: null,
      botId: 'bot-a'
    })
    const [scopedB] = await wrapAntigravityAcpMcpServers('antigravity', [botBStdio], '/tmp', {
      launcher: null,
      botId: 'bot-b'
    })
    // Identical server definition under a different bot must still get a distinct name.
    const [scopedBWithAConfig] = await wrapAntigravityAcpMcpServers(
      'antigravity',
      [botAClone],
      '/tmp',
      { launcher: null, botId: 'bot-b' }
    )
    const [scopedARelay] = await wrapAntigravityAcpMcpServers('antigravity', [botARelay], '/tmp', {
      launcher: null,
      botId: 'bot-a'
    })
    const [scopedBHostRelay] = await wrapAntigravityAcpMcpServers(
      'antigravity',
      [botBRelay],
      '/tmp',
      { launcher: null, botId: 'bot-b' }
    )
    const [scopedHostRelay] = await wrapAntigravityAcpMcpServers(
      'antigravity',
      [hostRelay],
      '/tmp',
      { launcher: null, botId: null }
    )

    const names = [
      scopedA!.name,
      scopedB!.name,
      scopedBWithAConfig!.name,
      scopedARelay!.name,
      scopedBHostRelay!.name,
      scopedHostRelay!.name
    ]
    for (const name of names) {
      expect(name).toMatch(/^correspondence_[0-9a-f]{8}$/)
      expect(name).not.toBe('correspondence')
    }
    expect(new Set(names).size).toBe(names.length)

    // Non-Antigravity agents keep their un-suffixed logical names.
    expect(scopeAntigravityAcpMcpServers('claude', [botAStdio], { botId: 'bot-a' })).toEqual([
      botAStdio
    ])
  })

  it('keeps relayed server names stable across restart port/token rotation and Windows launcher wrapping', async () => {
    const boot1 = relayedHttpServer(
      'correspondence',
      51001,
      '/bot-tools/cred1234/mcp?normalize=array-items',
      'token-boot-1'
    )
    const boot2 = relayedHttpServer(
      'correspondence',
      59876,
      '/bot-tools/cred1234/mcp?normalize=array-items',
      'token-boot-2'
    )
    const differentCredential = relayedHttpServer(
      'correspondence',
      59876,
      '/bot-tools/cred5678/mcp?normalize=array-items',
      'token-boot-2'
    )

    const name1 = scopeAntigravityAcpMcpServerName(boot1, { botId: 'bot-a' })
    const name2 = scopeAntigravityAcpMcpServerName(boot2, { botId: 'bot-a' })
    const nameChanged = scopeAntigravityAcpMcpServerName(differentCredential, { botId: 'bot-a' })
    expect(name1).toBe(name2)
    expect(nameChanged).not.toBe(name1)

    // Wrapping stdio behind a Windows .cmd launcher must keep the exact same scoped name.
    const raw = stdioServer('correspondence', 'secret-a')
    const [unwrapped] = await wrapAntigravityAcpMcpServers('antigravity', [raw], '/tmp', {
      launcher: null,
      botId: 'bot-a'
    })
    const [wrappedWin] = await wrapAntigravityAcpMcpServers('antigravity', [raw], '/tmp', {
      launcher: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Orca\\orca.cmd',
      platform: 'win32',
      botId: 'bot-a'
    })
    expect(wrappedWin!.name).toBe(unwrapped!.name)
    expect('command' in wrappedWin! && wrappedWin.command).toBe('cmd')
  })

  it('clamps names over 55 chars to <= 64 chars without colliding on shared prefixes', () => {
    const prefix = 'a'.repeat(55)
    const first = scopeAntigravityAcpMcpServerName(stdioServer(`${prefix}-one`, 's'), {
      botId: 'bot-a'
    })
    const second = scopeAntigravityAcpMcpServerName(stdioServer(`${prefix}-two`, 's'), {
      botId: 'bot-a'
    })
    expect(first.length).toBe(64)
    expect(second.length).toBe(64)
    expect(first).not.toBe(second)
  })
})
