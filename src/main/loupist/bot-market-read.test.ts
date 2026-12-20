import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, onTestFinished } from 'vitest'
import { createOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { makeTestBot } from '../bots/bot.test-fixture'
import { closeTestStores, createStore, testState } from '../persistence/persistence-test-harness'
import { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { mainProcessState } from '../startup/main-process-state'
import type { BotActingTurn } from '../bots/bot-request-asker'
import type { RpcContext } from '../runtime/rpc/core'
import {
  issueSessionCallerToken,
  revokeSessionCallerToken
} from '../runtime/agent-session/environment/session-caller-tokens'
import { matchesSignalOrigin } from './bot-events'
import { isKnowledgeLookup, linkedKnowledgeAction } from './context/knowledge-access-policy'
import { workspaceRoomAccess } from './workspace-access'
import { resolveWatchOwner } from './watchlist-owner'
import { marketReader, ownerMarketAccess } from './bot-market-read'

it('limits changes in the selected workspace to direct private owner requests', () => {
  const owner: BotActingTurn = {
    rootItemId: 'message',
    request: null,
    askers: [],
    askedBy: [],
    typedByOwner: true,
    typedByPerson: true,
    actingOnRequestId: null,
    requestIds: [],
    wokenAt: null
  }
  const chart = { selector: 'id:research', objectId: 'chart' }
  const selection = { ...chart, command: { action: 'read-selection' as const } }
  expect(ownerMarketAccess(selection, owner, true)).toBe(true)
  expect(ownerMarketAccess(selection, owner, false)).toBe(false)
  expect(ownerMarketAccess(selection, { ...owner, typedByAnother: true }, true)).toBe(false)
  expect(ownerMarketAccess(selection, { ...owner, actingOnRequestId: 'delegate' }, true)).toBe(
    false
  )
  const run = { ...owner, automationRun: true as const, privateRunId: 'private' }
  const load = {
    ...chart,
    selector: 'id:@source',
    command: {
      action: 'load' as const,
      tf: '1m' as const,
      bars: [{ timestamp: 60000, open: 1, high: 1, low: 1, close: 1 }],
      source: 'fixture'
    }
  }
  const open = { ...load, command: { action: 'open' as const } }
  expect(ownerMarketAccess(open, owner, true)).toBe(true)
  expect(ownerMarketAccess(open, run, false)).toBe(false)
  const write = { action: 'source-update' as const, selector: 'id:@source' }
  expect(ownerMarketAccess(write, owner, true)).toBe(true)
  const opened = { ...owner, rootObservedAt: 100 }
  expect(ownerMarketAccess(write, opened, true, 99)).toBe(true)
  expect(ownerMarketAccess(write, opened, true, 101)).toBe(false)
  expect(ownerMarketAccess(write, owner, true, 101)).toBe(false)
  expect(ownerMarketAccess(write, run, false)).toBe(false)
  const record = { ...write, action: 'source-record' as const }
  expect(ownerMarketAccess(record, run, false)).toBe(true)
  expect(ownerMarketAccess({ ...record, selector: 'id:named' }, run, false)).toBe(false)
  expect(ownerMarketAccess(record, { ...owner, typedByPerson: undefined }, true)).toBe(false)
  expect(ownerMarketAccess(load, owner, true)).toBe(true)
  expect(ownerMarketAccess(load, run, true)).toBe(false)
  expect(ownerMarketAccess(load, { ...owner, typedByPerson: undefined }, true)).toBe(false)
  expect(ownerMarketAccess({ ...load, selector: 'id:elsewhere' }, owner, true)).toBe(false)
  const select = { action: 'source-set' as const, choice: '0123456789abcdef' }
  expect(ownerMarketAccess(select, owner, true)).toBe(true)
  const home = { ...owner, typedByOwner: undefined, askers: [{ kind: 'owner' as const }] }
  expect(ownerMarketAccess(select, home, true)).toBe(true)
  expect(ownerMarketAccess(select, { ...home, typedByPerson: undefined }, true)).toBe(false)
  expect(ownerMarketAccess(select, owner, false)).toBe(false)
  expect(ownerMarketAccess(select, run, true)).toBe(false)
  expect(ownerMarketAccess({ action: 'source-clear' }, run, false)).toBe(false)
  expect(ownerMarketAccess({ action: 'source-lookup', selector: 'id:@source' }, run, false)).toBe(
    true
  )
  expect(ownerMarketAccess(selection, { ...owner, automationRun: true }, true)).toBe(false)
  expect(ownerMarketAccess({ action: 'list', selector: chart.selector }, run, false)).toBe(false)
  expect(ownerMarketAccess(selection, run, false)).toBe(false)
  expect(ownerMarketAccess({ action: 'source-lookup', selector: chart.selector }, run, false)).toBe(
    false
  )
  expect(ownerMarketAccess({ action: 'list', selector: 'id:@source' }, run, false)).toBe(true)
  expect(ownerMarketAccess({ ...selection, selector: 'id:@source' }, run, false)).toBe(true)
  expect(
    ownerMarketAccess({ ...chart, command: { action: 'list', recoverLegacy: true } }, run, false)
  ).toBe(false)
  expect(
    ownerMarketAccess({ ...chart, command: { action: 'rename', name: 'new' } }, owner, true)
  ).toBe(false)
  expect(
    ownerMarketAccess(
      { action: 'remove', selector: chart.selector, id: 'item', requestId: 'request' },
      owner,
      true
    )
  ).toBe(false)
})

const sessionId = createOrcaSessionId(() => 'c9ef6a1f-c119-43d4-88ec-bebc37925301')
const spawnToken = 'local-test'

function localCaller(bot = false) {
  testState.dir = mkdtempSync(join(tmpdir(), 'loupist-market-access-'))
  const db = new OrchestrationDb(':memory:')
  onTestFinished(async () => {
    db.close()
    await closeTestStores()
    rmSync(testState.dir, { recursive: true, force: true })
  })
  const store = createStore()
  const group = store.createProjectGroup({
    name: 'Local',
    parentPath: testState.dir,
    connectionId: null,
    parentGroupId: null,
    createdFrom: 'manual'
  })
  const folder = store.createFolderWorkspace({
    projectGroupId: group.id,
    folderPath: testState.dir
  })
  const workspaceId = `folder:${folder.id}`
  if (bot) {
    store.saveBot(
      makeTestBot({
        folderWorkspaceId: folder.id,
        projectId: 'research',
        paused: true,
        templateId: 'company-tracker'
      })
    )
  }
  const runtime = new OrcaRuntimeService(store)
  runtime.setOrchestrationDb(db)
  const teammates = new Set<string>()
  vi.spyOn(runtime, 'chatTabPersonOf').mockReturnValue('owner')
  vi.spyOn(runtime, 'teammateChatTabSessionIds').mockReturnValue(teammates)
  vi.spyOn(runtime, 'resolveTerminalWorkspaceLaunchScope').mockImplementation(async (selector) => ({
    id: selector === 'alias' ? 'folder:other' : workspaceId,
    folderWorkspace: folder,
    connectionId: null,
    repo: null,
    path: folder.folderPath
  }))
  const ctx: RpcContext = {
    caller: { kind: 'local-cli' },
    runtime,
    orchestrationCaller: {
      workspaceId,
      sessionId,
      orcaSessionId: sessionId,
      address: `orca_session_id:${sessionId}`,
      terminalHandle: null,
      paneKey: null,
      verifiedLaunch: { spawnToken, fence: 1 }
    }
  }
  return { ctx, teammates, store, workspaceId }
}

it('checks a paused bot before opening an explicitly named Knowledge room', async () => {
  const { ctx } = localCaller(true)
  issueSessionCallerToken(sessionId, spawnToken)
  try {
    await expect(
      workspaceRoomAccess(mainProcessState, 'id:elsewhere', () => true, ctx)
    ).rejects.toThrow('private investment bot')
  } finally {
    revokeSessionCallerToken(sessionId, spawnToken)
  }
})

it('binds chart and watchlist access to the resolved owner workspace and revokes it for teammates', async () => {
  const { ctx, teammates, store, workspaceId } = localCaller()
  const { runtime } = ctx
  issueSessionCallerToken(sessionId, spawnToken)
  try {
    for (const request of [
      { action: 'list', selector: 'alias' },
      { command: { action: 'list' }, objectId: 'chart', selector: 'alias' }
    ] as const) {
      const reader = await marketReader(ctx, request)
      await expect(resolveWatchOwner(runtime, store, request.selector, reader)).rejects.toThrow(
        'current workspace'
      )
      const local = { ...request, selector: `id:${workspaceId}` }
      const access = await resolveWatchOwner(
        runtime,
        store,
        local.selector,
        await marketReader(ctx, local)
      )
      expect(access.current()).toBe(true)
      teammates.add(sessionId)
      expect(access.current()).toBe(false)
      await expect(marketReader(ctx, local)).rejects.toThrow('Local owner access required')
      teammates.delete(sessionId)
    }
  } finally {
    revokeSessionCallerToken(sessionId, spawnToken)
  }
})

it('separates linked research writes from settings, rule changes and destructive edits', () => {
  const base = { selector: 'id:@source', requestId: 'save' }
  const world = { ...base, action: 'world' as const }
  expect(linkedKnowledgeAction({ ...world, verb: 'propose' })).toBe('source-record')
  expect(linkedKnowledgeAction({ ...base, action: 'ingest', input: 'figures' })).toBe(
    'source-record'
  )
  expect(linkedKnowledgeAction({ ...world, verb: 'configure' })).toBeUndefined()
  expect(linkedKnowledgeAction({ ...world, verb: 'extract' })).toBe('source-update')
  expect(linkedKnowledgeAction({ ...world, verb: 'withdraw' })).toBe('source-update')
  const patch = { action: 'page.patch' as const, id: 'entity/company' }
  expect(linkedKnowledgeAction({ ...base, lens: patch })).toBe('source-record')
  expect(
    linkedKnowledgeAction({ ...base, lens: { ...patch, id: 'method/research' } })
  ).toBeUndefined()
  const rules = { ...base, lens: { action: 'rules.get' as const } }
  expect(linkedKnowledgeAction(rules)).toBe('source-lookup')
  expect(isKnowledgeLookup({ ...rules, selector: 'id:other' })).toBe(false)
  expect(linkedKnowledgeAction({ ...base, lens: { action: 'rules.set' } })).toBeUndefined()
  expect(linkedKnowledgeAction({ ...base, lens: { action: 'rules.toggle' } })).toBeUndefined()
})

it('limits linked access to signals from the saved project or the exact workspace', () => {
  const source = { workspace: 'one', fingerprint: 'stamp', selectedAt: 9 }
  const bot = { projectId: 'A', investmentSource: source }
  expect(matchesSignalOrigin(bot, { kind: 'world', project: 'A' })).toBe(true)
  expect(matchesSignalOrigin({ ...bot, projectId: 'B' }, { kind: 'world', project: 'A' })).toBe(
    false
  )
  expect(matchesSignalOrigin(bot, { kind: 'chart', workspace: 'two' })).toBe(false)
  expect(matchesSignalOrigin(bot, { kind: 'program', workspace: 'one' })).toBe(true)
  expect(matchesSignalOrigin(bot, undefined)).toBe(false)
})
