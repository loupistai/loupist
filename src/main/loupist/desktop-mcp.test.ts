import { lifecycle } from '../core-desktop/lifecycle-coordinator'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { McpServerRequestAdd } from '../../shared/rpc-contract/mcp-servers-params'
import { readHostEntries } from '../mcp-servers/mcp-host-list'
import { setMainHttpClient } from '../network/http-client'
import { InvalidArgumentError, type RpcContext } from '../runtime/rpc/core'
import { MCP_SERVER_METHODS } from '../runtime/rpc/methods/mcp-servers'
import { addWorkspaceMcpServer, resumeWorkspaceMcpReview } from './desktop-mcp'
import { runWorkspaceRequest } from './rpc'
import { sealWrites } from './write-barrier'

const desktop = vi.hoisted(() => ({
  visible: true,
  answer: async () => ({ response: 0 }),
  isDestroyed: () => false,
  isVisible: () => desktop.visible,
  isMinimized: () => false
}))
vi.mock('../window/app-window-registry', () => ({
  focusedFullWindow: () => ({ trust: 'full', window: desktop }),
  fullAppWindows: () => []
}))
vi.mock('electron', () => ({
  dialog: { showMessageBox: () => desktop.answer() }
}))

const workspaceId = 'project::/research'
const access = { workspace: workspaceId, cwd: '/research', current: () => true }
const server = { name: 'research', command: 'uvx', args: ['--from', 'research', 'run server'] }
const request = { workspaceId, server }
let folder: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'loupist-mcp-'))
  desktop.visible = true
  desktop.answer = async () => ({ response: 1 })
})
afterEach(() => {
  setMainHttpClient(null)
  rmSync(folder, { recursive: true, force: true })
})

test('a caller cannot supply consent, broaden scope or hide part of a launch', () => {
  for (const input of [
    { ...request, approved: true },
    { ...request, workspaces: { later: true, on: [], off: [] } },
    { workspaceId, server: { ...server, env: { PATH: '/other' } } },
    { workspaceId, server: { ...server, args: ['one\u202etwo'] } },
    { workspaceId, server: { ...server, url: 'https://example.test' } },
    { workspaceId, server: { name: 'data', url: 'https://token@example.test' } },
    { workspaceId, server: { name: 'data', url: 'file:///tmp' } }
  ]) {
    expect(McpServerRequestAdd.safeParse(input).success).toBe(false)
  }
})

test('the CLI cannot bypass approval with the Settings add or update methods', async () => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: refusal precedes all runtime access.
  const context = { caller: { kind: 'local-cli' } } as RpcContext
  const add = MCP_SERVER_METHODS.find((method) => method.name === 'mcpServers.add')!
  const update = MCP_SERVER_METHODS.find((method) => method.name === 'mcpServers.update')!
  const config = { ...server, env: [] }
  await expect(add.handler({ config }, context)).rejects.toBeInstanceOf(InvalidArgumentError)
  await expect(
    update.handler({ config, id: 'research', version: 'a'.repeat(64) }, context)
  ).rejects.toBeInstanceOf(InvalidArgumentError)
})

test('paired, plugin and shared callers cannot request local MCP approval', async () => {
  for (const caller of [
    { caller: { kind: 'paired-device', deviceId: 'paired', agent: true } },
    { caller: { kind: 'local-cli' }, plugin: { key: 'plugin', name: 'Plugin' } },
    {
      caller: { kind: 'local-cli' },
      callerScope: { kind: 'bot-share', botId: 'bot', accountId: 'user' }
    }
  ] as const) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: rejected before desktop or runtime access.
    await expect(runWorkspaceRequest(request, caller as RpcContext)).rejects.toThrow('denied')
  }
})

test('only live desktop consent persists the reviewed argv, limited to this repo', async () => {
  const controller = new AbortController()
  const add = () =>
    addWorkspaceMcpServer(McpServerRequestAdd.parse(request), access, controller.signal, folder)
  desktop.visible = false
  const deferred = await add()
  if (!('link' in deferred) || !deferred.link) {
    throw new Error('missing link')
  }
  const id = deferred.link.split('/')[1]
  expect((await readHostEntries(folder)).entries).toEqual([])
  desktop.visible = true
  await expect(resumeWorkspaceMcpReview(id, 'folder:elsewhere', () => true)).rejects.toThrow()
  await expect(resumeWorkspaceMcpReview(id, workspaceId, () => false)).rejects.toThrow()
  desktop.answer = async () => ({ response: 0 })
  await expect(add()).rejects.toThrow()
  desktop.answer = async () => {
    controller.abort()
    return { response: 1 }
  }
  await expect(add()).rejects.toThrow()
  expect((await readHostEntries(folder)).entries).toEqual([])
  desktop.answer = async () => ({ response: 1 })
  await expect(resumeWorkspaceMcpReview(id, workspaceId, () => true)).rejects.toThrow()
  desktop.visible = false
  const review = await addWorkspaceMcpServer(
    McpServerRequestAdd.parse(request),
    access,
    new AbortController().signal,
    folder
  )
  if (!('link' in review) || !review.link) {
    throw new Error('missing link')
  }
  const validId = review.link.split('/')[1]
  await expect(resumeWorkspaceMcpReview(validId, workspaceId, () => true)).rejects.toThrow()
  desktop.visible = true
  const result = await resumeWorkspaceMcpReview(validId, workspaceId, () => true)
  await expect(resumeWorkspaceMcpReview(validId, workspaceId, () => true)).rejects.toThrow()
  expect(result).toEqual({
    id: expect.any(String),
    name: 'research',
    transport: 'command',
    workspaceId
  })
  expect((await readHostEntries(folder)).entries).toMatchObject([
    {
      server: { name: 'research', command: 'uvx', args: ['--from', 'research', 'run server'] },
      extras: { workspaces: { later: false, on: ['project'], off: [] } }
    }
  ])
})

test('MCP approval and restart exclude each other until the server has been saved', async () => {
  const add = () =>
    addWorkspaceMcpServer(
      McpServerRequestAdd.parse(request),
      access,
      new AbortController().signal,
      folder
    )
  const resume = await sealWrites()
  try {
    await expect(add()).rejects.toThrow(/restart/)
    expect((await readHostEntries(folder)).entries).toEqual([])
  } finally {
    resume()
  }
  desktop.answer = async () => {
    expect(lifecycle.inspect('unattended-auto').length).toBeGreaterThan(0)
    expect(() => lifecycle.reserve('manual-update')).toThrow()
    return { response: 1 }
  }
  await add()
  expect((await readHostEntries(folder)).entries).toHaveLength(1)
  expect(lifecycle.inspect('manual-update')).toEqual([])
})

test('URL discovery waits for approval and a workspace revoked during discovery cannot save a server', async () => {
  let current = true
  const folderId = 'folder:notes'
  const input = McpServerRequestAdd.parse({
    workspaceId: folderId,
    server: { name: 'notes', url: 'http://notes.test/mcp' }
  })
  const add = () =>
    addWorkspaceMcpServer(
      input,
      { ...access, workspace: folderId, current: () => current },
      new AbortController().signal,
      folder
    )
  let revoke = true
  setMainHttpClient({
    proxySession: () => null,
    fetch: async () => {
      if (revoke) {
        current = false
      }
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          serverInfo: { name: 'notes', version: '1' }
        }
      })
    }
  })
  desktop.answer = async () => ({ response: 0 })
  await expect(add()).rejects.toThrow()
  expect(current).toBe(true)
  desktop.answer = async () => ({ response: 1 })
  await expect(add()).rejects.toThrow(/Workspace/)
  expect((await readHostEntries(folder)).entries).toEqual([])
  current = true
  revoke = false
  await expect(add()).resolves.toMatchObject({ name: 'notes', transport: 'http' })
  expect((await readHostEntries(folder)).entries).toMatchObject([
    {
      server: { url: 'http://notes.test/mcp' },
      extras: { workspaces: { later: false, on: ['folder:notes'], off: [] } }
    }
  ])
})
