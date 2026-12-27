import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOrcaSessionId } from '../../../../shared/agent-session/identity/orca-session-address'
import type { Bot } from '../../../../shared/bot-types'
import { makeTestBot } from '../../../bots/bot.test-fixture'
import { cliWithLaunchTools } from '../../../bots/bot-launch-tools'
import type { BotToolsCli } from '../../../bots/bot-tools-host'
import { botToolRelay } from '../../../bots/tool-relay/bot-tool-relay'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { InvalidArgumentError, type RpcContext } from '../core'
import { namedOrCallerBot } from './bots-caller-bot'
import { botToolsHome } from './bots-tools'
import { targetBot } from './bots-tools-target'
import { BOT_TOOLS_HOST_MCP_METHODS } from './bots-tools-host-mcp'

const [setHostMcpServers] = BOT_TOOLS_HOST_MCP_METHODS
const BOT = makeTestBot({ id: 'scout', folder: 'scout', folderWorkspaceId: 'scout-home' })

function contextFor(caller: RpcContext['caller']) {
  let current = BOT
  const bots = {
    assertEnabled: () => {},
    list: () => [current, makeTestBot({ id: 'other', folderWorkspaceId: 'other-home' })],
    update: async (_id: string, edit: (bot: Bot) => Partial<Bot>) => {
      current = { ...current, ...edit(current) }
      return current
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: both methods read only runtime.bots and caller identity.
  return { runtime: { bots }, caller } as unknown as RpcContext
}

afterEach(() => {
  botToolRelay.close()
  vi.restoreAllMocks()
})

it('keeps tools and memory with the calling bot while letting chats name another bot', () => {
  const context = contextFor({ kind: 'local-cli' })
  expect(targetBot({ botId: 'other' }, context).id).toBe('other')
  const sessionId = createOrcaSessionId(() => 'chat-scout')
  context.orchestrationCaller = {
    sessionId,
    orcaSessionId: sessionId,
    address: 'orca_session_id:chat-scout',
    terminalHandle: null,
    paneKey: null,
    workspaceId: 'folder:scout-home',
    verifiedLaunch: { spawnToken: 'launch-scout', fence: 1 }
  }
  expect(targetBot({}, context).id).toBe('scout')
  expect(() => targetBot({ botId: 'other' }, context)).toThrow(InvalidArgumentError)
  expect(() => namedOrCallerBot({ botId: 'other' }, context, 'memory')).toThrow(
    InvalidArgumentError
  )
  expect(namedOrCallerBot({ botId: 'other' }, context).bot.id).toBe('other')
})

describe('bots.tools.setHostMcpServers', () => {
  it('refuses any agent’s CLI, so a bot never grants itself the host’s servers', async () => {
    for (const caller of [
      { kind: 'local-cli' as const },
      { kind: 'paired-device' as const, deviceId: 'd', agent: true as const },
      undefined
    ]) {
      const context = contextFor(caller)
      await expect(
        setHostMcpServers!.handler({ botId: BOT.id, enabled: true }, context)
      ).rejects.toThrow(InvalidArgumentError)
      expect(context.runtime.bots.list()[0]!.hostMcpServers).toBeUndefined()
    }
    const context = contextFor({ kind: 'desktop' })
    await expect(
      setHostMcpServers!.handler({ botId: BOT.id, enabled: true }, context)
    ).resolves.toEqual({ hostMcpServers: true })
    expect(context.runtime.bots.list()[0]!.hostMcpServers).toBe(true)
  })

  it('never restores a revoked host MCP relay grant from a stale bot snapshot or pre-revocation home', async () => {
    const botFolder = join(tmpdir(), 'orca-test-bot-scout')
    const hostFolder = join(tmpdir(), 'orca-test-host-mcp')
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: botToolsHome reads only id, agent, folder and hostMcpServers.
    let liveBot = {
      id: 'scout',
      agent: 'grok',
      folder: botFolder,
      hostMcpServers: true
    } as unknown as Bot
    const staleBot = liveBot
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: botToolsHome and setHostMcpServers read only runtime.bots.
    const runtime = {
      bots: {
        assertEnabled: () => {},
        list: () => [liveBot],
        update: vi.fn(async (_id: string, edit: (bot: Bot) => Partial<Bot>) => {
          liveBot = { ...liveBot, ...edit(liveBot) }
          return liveBot
        })
      }
    } as unknown as OrcaRuntimeService
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the method reads only runtime.bots and caller.
    const context = { runtime, caller: { kind: 'desktop' } } as unknown as RpcContext

    // Existing live token with host MCP reach before disable.
    const existing = await botToolRelay.grant(liveBot.id, { bot: botFolder, host: hostFolder })
    expect(botToolRelay.kept.of(existing.token)?.folders.host).toBeDefined()

    // Case 1: home captured BEFORE disable, cliWithLaunchTools runs AFTER disable.
    const preDisableHome = await botToolsHome(runtime, staleBot)
    expect(preDisableHome.hostMcpServers).toBe(true)

    await setHostMcpServers!.handler({ botId: liveBot.id, enabled: false }, context)
    expect(botToolRelay.kept.of(existing.token)?.folders.host).toBeUndefined()
    expect(botToolRelay.kept.isHostRevoked(liveBot.id)).toBe(true)

    const asCodexCli = (home: typeof preDisableHome): BotToolsCli => ({
      ...home,
      agent: 'codex',
      command: 'codex',
      prefixArgs: [],
      env: {},
      accountHome: null
    })

    await cliWithLaunchTools(asCodexCli(preDisableHome), [])
    expect(botToolRelay.kept.of(existing.token)?.folders.host).toBeUndefined()
    expect(botToolRelay.kept.isHostRevoked(liveBot.id)).toBe(true)

    // Case 2: stale Bot captured before async work, botToolsHome + cliWithLaunchTools run AFTER disable.
    const postDisableHome = await botToolsHome(runtime, staleBot)
    expect(postDisableHome.hostMcpServers).toBe(false)
    await cliWithLaunchTools(asCodexCli(postDisableHome), [])
    expect(botToolRelay.kept.of(existing.token)?.folders.host).toBeUndefined()
    expect(botToolRelay.kept.isHostRevoked(liveBot.id)).toBe(true)
  })
})
