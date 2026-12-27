import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, onTestFinished } from 'vitest'
import { createOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { makeTestBot } from '../bots/bot.test-fixture'
import { closeTestStores, createStore, testState } from '../persistence/persistence-test-harness'
import { drainOwnerSession } from './owner-session.test-fixture'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { createQueuedMessageTestRig } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { HOST_TEST_LOCATION } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { initOrcaProfilePaths } from '../orca-profiles/profile-storage-paths'
import { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { mainProcessState } from '../startup/main-process-state'
import type { BotActingTurn } from '../bots/access/bot-request-asker'
import type { RpcContext } from '../runtime/rpc/core'
import {
  issueSessionCallerToken,
  revokeSessionCallerToken
} from '../runtime/agent-session/environment/session-caller-tokens'
import { createOrchestrationRpcHarness } from '../runtime/rpc/methods/orchestration/rpc-test-harness'
import { runtimeBotGroups } from '../bots/bot-group-runtime'
import {
  privateRoster,
  ownerPost,
  roomOwnerTurn
} from '../runtime/rpc/callers/local-owner-audience'
import { freshOwnerFollowup } from '../runtime/rpc/callers/local-owner-session'
import { agentProgramView } from './program-view'
import { credentialFreeFeed } from '../runtime/rpc/methods/bots-tools-add'
import { matchesSignalOrigin } from './bot-events'
import { isKnowledgeLookup, linkedKnowledgeAction } from './context/knowledge-access-policy'
import { initialBotSource } from './bot-initial-source'
import { registerBotSources, savedSourceBinding, sourceHint } from './bot-source'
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
  const at = '2026-01-01T00:00:00Z'
  const settled = { status: 'completed', completed_at: at, capability_revoked_at: at } as const
  const fresh = { ...owner, turnItemId: 'new', rootObservedAt: Date.parse(at) + 1 }
  expect(freshOwnerFollowup(settled, fresh, 'new')).toBe(true)
  expect(freshOwnerFollowup(settled, fresh, 'old')).toBe(false)
  expect(freshOwnerFollowup({ ...settled, capability_revoked_at: null }, fresh, 'new')).toBe(false)
  for (const changed of [
    { readBack: true as const },
    { typedByOwner: undefined },
    { rootObservedAt: Date.parse(at) },
    { typedByAnother: true as const },
    { actingOnRequestId: 'old' },
    { automationRun: true as const },
    { askers: [{ kind: 'unknown' as const }] }
  ]) {
    expect(freshOwnerFollowup(settled, { ...fresh, ...changed }, 'new')).toBe(false)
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
  const consultation = {
    ...owner,
    actingOnRequestId: 'question',
    typedByPerson: undefined,
    typedByOwner: undefined,
    askers: [{ kind: 'owner' as const }]
  }
  for (const command of [
    { action: 'script-list' },
    { action: 'template-list' },
    { action: 'study-catalog' },
    { action: 'compare', revision: '6945b593-483a-4792-b340-dbd714ae3892' }
  ] as const) {
    const request = { ...load, command }
    expect(ownerMarketAccess(request, consultation, true, undefined, true)).toBe(true)
    expect(
      ownerMarketAccess(
        request,
        { ...consultation, askers: [{ kind: 'unknown' }] },
        true,
        undefined,
        true
      )
    ).toBe(false)
    expect(ownerMarketAccess(request, run, true)).toBe(true)
  }
  const put = {
    ...load,
    command: { action: 'script-put' as const, slug: 's', source: 'study("Test")' }
  }
  expect(ownerMarketAccess(put, fresh, true)).toBe(true)
  expect(ownerMarketAccess(put, consultation, true, undefined, true)).toBe(false)
  expect(ownerMarketAccess(put, run, true)).toBe(false)
  expect(ownerMarketAccess({ action: 'search', query: 'test' }, run, true)).toBe(true)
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
  const store = createStore()
  initOrcaProfilePaths()
  const runtime = new OrcaRuntimeService(store)
  runtime.setOrchestrationDb(db)
  onTestFinished(async () => {
    runtime.botItems.dispose()
    db.close()
    await closeTestStores()
    rmSync(testState.dir, { recursive: true, force: true })
  })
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

it('pins a private blank or custom bot to its local project and revokes the saved source on unlink', async () => {
  const {
    ctx: { runtime },
    store,
    workspaceId
  } = localCaller()
  const project = store.createProject({ id: 'research', displayName: 'Research' })
  const [folder] = store.getFolderWorkspaces()
  folder.projectId = project.id
  const ctx: RpcContext = { runtime, caller: { kind: 'desktop' } }
  onTestFinished(registerBotSources(runtime, store, () => true))
  for (const templateId of [undefined, 'custom']) {
    const bot = makeTestBot({ id: templateId ?? 'threads', templateId, projectId: project.id })
    store.saveBot(bot)
    const linked = await initialBotSource(bot, ctx)
    expect(linked.investmentSource?.workspace).toBe(workspaceId)
    expect(await sourceHint(linked)).toBe('Research')
    const pinned = await savedSourceBinding(runtime, linked)
    const access = await resolveWatchOwner(runtime, store, 'id:@source', {
      projectId: project.id,
      source: linked.investmentSource,
      current: () => !!pinned?.current()
    })
    expect(access.directory).toBe(testState.dir)
    expect(access.current()).toBe(true)
    const unlinked = await runtime.bots.update(bot.id, { projectId: null })
    expect(unlinked.investmentSource).toBeUndefined()
    expect(access.current()).toBe(false)
  }
})

it('checks a paused bot before opening an explicitly named Knowledge room', async () => {
  const { ctx } = localCaller(true)
  issueSessionCallerToken(sessionId, spawnToken)
  try {
    await expect(
      workspaceRoomAccess(mainProcessState, 'id:elsewhere', () => true, ctx)
    ).rejects.toThrow('private local bot')
  } finally {
    revokeSessionCallerToken(sessionId, spawnToken)
  }
})

it('binds chart and watchlist access to the resolved owner workspace and revokes it for teammates', async () => {
  const { ctx, teammates, store, workspaceId } = localCaller()
  const { runtime } = ctx
  const rig = await createQueuedMessageTestRig({
    sessionId,
    hostDeps: { mintSpawnToken: () => spawnToken },
    location: { ...HOST_TEST_LOCATION, workspaceId, workspaceKind: 'folder' }
  })
  setStructuredAgentSessionHost(rig.host)
  vi.spyOn(runtime, 'ensureStructuredAgentSessionHost').mockResolvedValue(undefined)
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
    const reader = await marketReader(ctx, { action: 'list', selector: `id:${workspaceId}` })
    expect(reader?.current()).toBe(true)
    setStructuredAgentSessionHost(null)
    expect(reader?.current()).toBe(false)
  } finally {
    revokeSessionCallerToken(sessionId, spawnToken)
    setStructuredAgentSessionHost(null)
    try {
      await drainOwnerSession(rig, sessionId)
    } finally {
      await rig.dispose()
    }
  }
})

it('separates linked research writes from settings, rule changes and destructive edits', () => {
  const base = { selector: 'id:@source', requestId: 'save' }
  const world = { ...base, action: 'world' as const }
  expect(linkedKnowledgeAction({ ...world, verb: 'propose' })).toBe('source-record')
  expect(linkedKnowledgeAction({ ...base, action: 'ingest', input: 'figures' })).toBe(
    'source-record'
  )
  expect(linkedKnowledgeAction({ ...world, verb: 'configure' })).toBe('source-update')
  expect(linkedKnowledgeAction({ ...world, verb: 'extract' })).toBe('source-update')
  expect(linkedKnowledgeAction({ ...world, verb: 'withdraw' })).toBe('source-update')
  const patch = { action: 'page.patch' as const, id: 'entity/company' }
  expect(linkedKnowledgeAction({ ...base, lens: patch })).toBe('source-record')
  expect(linkedKnowledgeAction({ ...base, lens: { ...patch, id: 'method/research' } })).toBe(
    'source-update'
  )
  const rules = { ...base, lens: { action: 'rules.get' as const } }
  expect(linkedKnowledgeAction(rules)).toBe('source-lookup')
  expect(isKnowledgeLookup({ ...rules, selector: 'id:other' })).toBe(false)
  expect(linkedKnowledgeAction({ ...base, lens: { action: 'rules.set' } })).toBe('source-update')
  expect(linkedKnowledgeAction({ ...base, lens: { action: 'rules.toggle' } })).toBe('source-update')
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

it('requires every active room seat to be a private local bot', () => {
  const bots = [makeTestBot(), makeTestBot({ id: 'peer' })]
  const room = { members: bots.map((b) => ({ botId: b.id, sessionId: b.id })) }
  expect(privateRoster(room, bots)).toBe(true)
  expect(privateRoster(room, [bots[0]])).toBe(false)
  expect(privateRoster(room, [bots[0], { ...bots[1], slackMirror: true }])).toBe(false)
  const legacyMirror = { ...bots[1], telegramMirror: true }
  expect(privateRoster(room, [bots[0], legacyMirror])).toBe(false)
  expect(privateRoster(room, [bots[0], { ...bots[1], paused: true }])).toBe(false)
  expect(
    privateRoster(
      {
        ...room,
        remoteMembers: [
          {
            environmentId: 'away',
            botId: 'other',
            chatSessionId: 'remote',
            computer: 'away',
            joinedAfter: 0,
            name: 'Other',
            avatar: null,
            agent: 'codex'
          }
        ]
      },
      bots
    )
  ).toBe(false)
})

it('bounds program diagnostics without leaking process inputs or credentials', () => {
  const program = {
    name: 'watch',
    id: 'p',
    revision: 'r',
    status: 'error' as const,
    kind: 'daemon' as const,
    command: 'python',
    cwd: '.',
    args: ['PRIVATE_ARG'],
    last: {
      started: 1,
      log: `Disconnected\nappsecret: PRIVATE_KEY\nAuthorization: Bearer PRIVATE_TOKEN\n${'한'.repeat(
        20000
      )}`
    }
  }
  const shown = agentProgramView(program, false)
  expect(shown.last?.log).toBe('')
  const logs = agentProgramView(program, true)
  expect(logs.last?.log).toContain('Disconnected')
  expect(Buffer.byteLength(logs.last!.log)).toBeLessThanOrEqual(16384)
  expect(JSON.stringify(logs)).not.toContain('PRIVATE_')
})

it('permits only credential-free catalog feed grants without replacement or trading', () => {
  const input = {
    provider: 'investment',
    id: 'coingecko',
    fields: {},
    options: { environment: 'live', orders: false, publicFeed: true }
  }
  expect(credentialFreeFeed(input)).toBe(true)
  for (const change of [
    { id: 'binance' },
    { replace: true },
    { fields: { key: 'x' } },
    { options: { ...input.options, profileId: 'p' } },
    { options: { ...input.options, orders: true } }
  ]) {
    expect(credentialFreeFeed({ ...input, ...change })).toBe(false)
  }
})

it('binds a private room grant to the recorded owner post and live seat revision', () => {
  const h = createOrchestrationRpcHarness()
  onTestFinished(() => h.cleanup())
  const { runtime } = h.setup(false)
  const { store } = runtimeBotGroups(runtime)
  const bot = makeTestBot({ id: 'lead' })
  const sessionId = 'bot-group-member-lead'
  store.put({
    id: 'room',
    name: 'Research',
    hostId: 'local',
    revision: 1,
    folder: '/work/project',
    folderWorkspaceId: 'home',
    createdAt: 0,
    members: [
      { botId: bot.id, sessionId },
      { botId: 'other', sessionId: 'bot-group-member-other' }
    ],
    replyMode: { kind: 'all' }
  })
  for (const operationId of ['post', 'unverified', 'report']) {
    store.append({
      id: operationId,
      groupId: 'room',
      author: { kind: 'owner' },
      text: 'Review this',
      createdAt: 1,
      ...(operationId !== 'unverified' && { localOwnerRevision: 1 }),
      ...(operationId === 'report' && { fromReports: true }),
      turns: [
        { operationId, botId: bot.id, botName: 'Lead', avatar: null, agent: 'codex', sessionId }
      ]
    })
  }
  const queued: BotActingTurn = {
    request: null,
    rootItemId: 'queued',
    rootOperation: 'post',
    queuedUserPost: true,
    singleMessage: true,
    askers: [{ kind: 'owner' }],
    askedBy: [],
    actingOnRequestId: null,
    requestIds: [],
    wokenAt: null
  }
  expect(roomOwnerTurn(runtime, bot, sessionId, queued).typedByPerson).toBe(true)
  expect(
    roomOwnerTurn(runtime, bot, sessionId, { ...queued, rootOperation: 'report' }).typedByPerson
  ).toBeUndefined()
  expect(ownerPost(runtime, bot, sessionId, 'post')).toBe(true)
  expect(ownerPost(runtime, bot, sessionId, 'report')).toBe(false)
  expect(ownerPost(runtime, bot, sessionId, 'unverified')).toBe(false)
  expect(ownerPost(runtime, bot, sessionId, 'missing')).toBe(false)
  store.put({ ...store.get('room'), revision: 2 })
  expect(ownerPost(runtime, bot, sessionId, 'post')).toBe(false)
})
