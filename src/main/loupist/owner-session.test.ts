import { expect, it, onTestFinished, vi } from 'vitest'
import { createOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../shared/agent-session/journal/agent-session-journal-types'
import { agentSessionMessagePayload } from '../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { drainOwnerSession } from './owner-session.test-fixture'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import {
  HOST_TEST_NOW,
  HOST_TEST_THREAD,
  HOST_TEST_LOCATION,
  hostTestMessage,
  hostTestOperationId
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities,
  structuredWorkerProcessIncarnation
} from '../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import {
  issueSessionCallerToken,
  revokeSessionCallerToken
} from '../runtime/agent-session/environment/session-caller-tokens'
import { createOrchestrationRpcHarness } from '../runtime/rpc/methods/orchestration/rpc-test-harness'
import type { RpcContext } from '../runtime/rpc/core'
import { testState, createStore, closeTestStores } from '../persistence/persistence-test-harness'
import { linkedQuestion, questionCurrent } from '../runtime/rpc/callers/local-owner-audience'
import { makeTestBot } from '../bots/bot.test-fixture'
import type { BotActingTurn } from '../bots/access/bot-request-asker'
import { canEditBotAutomation, marketReader } from './bot-market-read'
import { workspaceSessionCheck } from '../runtime/rpc/callers/local-owner-session'
import { botMcpReviewAccess } from './desktop-mcp'
import { registerBotSources, savedSourceBinding } from './bot-source'
import { resolveWatchOwner } from './watchlist-owner'
import { StorageClient } from './storage/client'
import { localPrograms } from './programs'
import { programResults } from './program-view'

async function disposeOwnerRig(rig: QueuedMessageTestRig, sessionId: string) {
  try {
    await drainOwnerSession(rig, sessionId)
  } finally {
    await closeTestStores()
    await rig.dispose()
  }
}

it('retires the worker grant, then authenticates only a new host-typed turn in the same tab', async () => {
  const h = createOrchestrationRpcHarness()
  const sessionId = createOrcaSessionId(() => '6134626b-c14d-4d80-8045-6df6a26d0948')
  const terminalHandle = mintStructuredWorkerHandle()
  const paneKey = mintStructuredWorkerPaneKey(sessionId)
  const workspaceId = HOST_TEST_LOCATION.workspaceId
  const spawnToken = 'worker-test'
  vi.setSystemTime(HOST_TEST_NOW - 1000)
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const rig = await createQueuedMessageTestRig({
    sessionId,
    hostDeps: { mintSpawnToken: () => spawnToken }
  })
  testState.dir = rig.root
  const { runtime, db } = h.setup(false, createStore())
  setStructuredAgentSessionHost(rig.host)
  issueSessionCallerToken(sessionId, spawnToken)
  onTestFinished(async () => {
    revokeSessionCallerToken(sessionId, spawnToken)
    setStructuredAgentSessionHost(null)
    structuredWorkerIdentities.forget(terminalHandle)
    await disposeOwnerRig(rig, sessionId)
    h.cleanup()
    vi.restoreAllMocks()
  })
  await rig.store.setSessionTabVisibility(sessionId, true)
  vi.spyOn(runtime, 'ensureStructuredAgentSessionHost').mockResolvedValue(undefined)
  vi.spyOn(runtime, 'chatTabPersonOf').mockReturnValue('owner')
  vi.spyOn(runtime, 'teammateChatTabSessionIds').mockReturnValue(new Set())
  vi.spyOn(runtime.bots, 'list').mockReturnValue([])
  const run = db.createRun({
    objective: 'charts',
    coordinatorHandle: 'term_coordinator',
    coordinatorPaneKey: 'tab_coordinator:11111111-1111-4111-8111-111111111111'
  })
  const task = db.createTask({ spec: 'build', runId: run.id })
  const { dispatch } = db.createStartingWorkerDispatch({
    creator: { kind: 'system' },
    maxDepth: 10,
    taskId: task.id,
    startOptions: {}
  })
  db.prepareStartingWorkerAuthority({
    dispatchId: dispatch.id,
    handle: terminalHandle,
    paneKey,
    processIncarnation: structuredWorkerProcessIncarnation(sessionId),
    hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
    worktreeId: workspaceId,
    terminalOwnership: 'created',
    effects: [],
    setupState: 'not_applicable'
  })
  db.markWorkerDispatchReady(dispatch.id)
  const caller = {
    workspaceId,
    sessionId,
    orcaSessionId: sessionId,
    address: `orca_session_id:${sessionId}`,
    terminalHandle,
    paneKey,
    verifiedLaunch: { spawnToken, fence: 1 }
  }
  const access = () =>
    workspaceSessionCheck(runtime, workspaceId, sessionId, savedSourceBinding, caller)
  const during = await access()
  expect(during()).toBe(true)
  expect(during.direct).toBe(false)
  const ctx: RpcContext = { runtime, caller: { kind: 'local-cli' }, orchestrationCaller: caller }
  const reader = await marketReader(ctx, {
    selector: `id:${workspaceId}`,
    objectId: 'chart',
    command: { action: 'rename', name: 'Owner chart' }
  })
  expect(reader?.current()).toBe(true)
  expect(reader?.direct).toBe(false)
  expect(await canEditBotAutomation(ctx, 'bot')).toBe(false)
  db.settleWorkerReport({
    taskId: task.id,
    dispatchId: dispatch.id,
    outcome: 'succeeded',
    result: 'ready'
  })
  expect(during()).toBe(false)
  expect(reader?.current()).toBe(false)
  expect((await access())()).toBe(false)
  vi.setSystemTime(HOST_TEST_NOW)
  await beginOwnerTurn(rig, sessionId)
  const fresh = await access()
  expect(fresh.direct).toBe(true)
  expect(fresh()).toBe(true)
  const selector = `id:${workspaceId}`
  for (const request of [
    { action: 'list', selector },
    { command: { action: 'list' }, objectId: 'chart', selector }
  ] as const) {
    expect((await marketReader(ctx, request))?.current()).toBe(true)
  }
  const storage = new StorageClient(() => {
    throw new Error('read only')
  })
  const programs = localPrograms(storage, () => {})
  onTestFinished(async () => {
    await programs.close()
    await storage.close()
  })
  const id = 'script'
  const item = {
    id,
    revision: 'first',
    name: 'feed',
    status: 'stopped',
    command: 'python',
    args: ['private'],
    kind: 'daemon',
    cwd: '.',
    last: { started: 1, log: 'Disconnected\nappsecret: TOP_SECRET' }
  }
  vi.spyOn(storage, 'read').mockResolvedValue({
    version: 1,
    body: Buffer.from(JSON.stringify({ schemaVersion: 2, items: [item] }))
  })
  const owner = { scope: 'programs', workspace: workspaceId, cwd: rig.root, current: fresh }
  const read = async (program: 'show' | 'logs') => {
    const request = { program, id, selector }
    const [result] = programResults(await programs.request(owner, request), request)
    return result
  }
  expect((await read('show')).last?.log).toBe('')
  const logs = await read('logs')
  expect(logs.last?.log).toContain('Disconnected')
  expect(JSON.stringify(logs)).not.toContain('TOP_SECRET')
  await rig.store.setSessionTabVisibility(sessionId, false)
  expect(fresh()).toBe(false)
  await expect(read('logs')).rejects.toThrow('denied')
})

it('binds an admitted consultation to the owner, both links, the return chat and the unanswered question', async () => {
  const sessionId = 'owner-side-tab'
  const rig = await createQueuedMessageTestRig({
    sessionId,
    location: { ...HOST_TEST_LOCATION, workspaceId: 'folder:w1', workspaceKind: 'folder' }
  })
  const h = createOrchestrationRpcHarness()
  const { runtime, db } = h.setup(false)
  setStructuredAgentSessionHost(rig.host)
  onTestFinished(async () => {
    setStructuredAgentSessionHost(null)
    await disposeOwnerRig(rig, sessionId)
    h.cleanup()
    vi.restoreAllMocks()
  })
  const source = { workspace: 'research', fingerprint: 'same-project', selectedAt: 5 }
  const sender = makeTestBot({ templateId: 'company-tracker', investmentSource: source })
  const target = { ...sender, id: 'analyst', folderWorkspaceId: 'w2' }
  const bots = vi.spyOn(runtime.bots, 'list').mockReturnValue([sender, target])
  vi.spyOn(runtime.bots, 'enabled').mockReturnValue(true)
  vi.spyOn(runtime, 'chatTabPersonOf').mockReturnValue('owner')
  vi.spyOn(runtime, 'teammateChatTabSessionIds').mockReturnValue(new Set())
  const turn: BotActingTurn = {
    askers: [{ kind: 'owner' }],
    askedBy: [],
    rootItemId: 'post',
    rootObservedAt: 7,
    typedByOwner: true,
    typedByPerson: true,
    singleMessage: true,
    request: null,
    requestIds: [],
    actingOnRequestId: null,
    wokenAt: null
  }
  const grant = (t: BotActingTurn) => linkedQuestion(runtime, sender, sessionId, target, t)
  const linkedRead = grant(turn)
  expect(linkedRead).toBeDefined()
  expect(grant({ ...turn, readBack: true })).toBeUndefined()
  expect(grant({ ...turn, askers: [...turn.askers, { kind: 'unknown' }] })).toBeUndefined()
  expect(grant({ ...turn, actingOnRequestId: 'mail' })).toBeUndefined()
  const record = {
    purpose: 'question',
    fromBotId: sender.id,
    toBotId: target.id,
    askers: turn.askers,
    linkedRead
  }
  const admitted = db.admitBotRequest({
    ...record,
    rootKey: 'consult',
    purpose: 'question',
    depth: 1,
    record: JSON.stringify(record),
    message: {
      from: 'orca_session_id:owner-side-tab',
      to: 'orca_session_id:analyst-chat',
      subject: 'verify',
      type: 'question'
    }
  })
  if (admitted.kind !== 'sent') {
    throw new Error('Question was refused')
  }
  const id = admitted.message.id
  const current = () => questionCurrent(runtime, target, 'analyst-chat', id)
  expect(current()).toEqual({ session: sessionId, workspace: 'folder:w1' })
  expect(questionCurrent(runtime, target, 'another-chat', id)).toBe(false)
  expect(
    questionCurrent(
      runtime,
      { ...target, investmentSource: { ...source, selectedAt: 9 } },
      'analyst-chat',
      id
    )
  ).toBe(false)
  bots.mockReturnValue([{ ...sender, paused: true }, target])
  expect(current()).toBe(false)
  bots.mockReturnValue([{ ...sender, investmentSource: { ...source, selectedAt: 9 } }, target])
  expect(current()).toBe(false)
  bots.mockReturnValue([sender, target])
  db.recordBotAnswer(id)
  expect(current()).toBe(false)
})

async function beginOwnerTurn(rig: QueuedMessageTestRig, sessionId: string) {
  const op = hostTestOperationId()
  const body = { ...hostTestMessage('Check the connection'), typedBy: { by: 'host' as const } }
  const envelope = rig.envelope({ body: agentSessionMessagePayload(body) }, 'agentSession.send', op)
  await rig.host.send(QUEUED_RIG_CALLER, { envelope, body, userSend: true })
  rig.proveOpen()
  await rig.settleAccepted(op, 'owner')
  const identity = {
    provider: 'codex' as const,
    threadId: HOST_TEST_THREAD,
    turnId: 'owner',
    ordinal: 0
  }
  rig.providerEvents().appendLifecycleBatch!(
    'owner:running',
    [
      {
        kind: 'item',
        identity,
        body: {
          kind: 'turn',
          turnId: 'owner',
          userItemId: agentJournalSubmissionKey(op),
          state: 'running',
          startedAt: HOST_TEST_NOW
        },
        turnScope: AGENT_JOURNAL_THREAD_SCOPE
      }
    ],
    { lifecycle: true }
  )
  await rig.host.flushStreamedEvents(sessionId)
}

it('keeps an owner-requested MCP review bound to the private project after the bot exits', async () => {
  const sessionId = createOrcaSessionId(() => 'f86bf815-7cc7-4667-80b0-2e5a6a4c405b')
  const workspaceId = 'folder:w1'
  const spawnToken = 'review-test'
  const rig = await createQueuedMessageTestRig({
    sessionId,
    hostDeps: { mintSpawnToken: () => spawnToken },
    location: { ...HOST_TEST_LOCATION, workspaceId, workspaceKind: 'folder' }
  })
  testState.dir = rig.root
  const store = createStore()
  const h = createOrchestrationRpcHarness()
  const { runtime } = h.setup(false, store)
  const ctx: RpcContext = {
    runtime,
    caller: { kind: 'local-cli' },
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
  setStructuredAgentSessionHost(rig.host)
  issueSessionCallerToken(sessionId, spawnToken)
  onTestFinished(async () => {
    revokeSessionCallerToken(sessionId, spawnToken)
    setStructuredAgentSessionHost(null)
    await disposeOwnerRig(rig, sessionId)
    h.cleanup()
    vi.restoreAllMocks()
  })
  const group = store.createProjectGroup({
    name: 'Local',
    parentPath: rig.root,
    connectionId: null,
    parentGroupId: null,
    createdFrom: 'manual'
  })
  const folder = store.createFolderWorkspace({ projectGroupId: group.id, folderPath: rig.root })
  const target = `folder:${folder.id}`
  vi.spyOn(runtime, 'resolveTerminalWorkspaceLaunchScope').mockResolvedValue({
    id: target,
    folderWorkspace: folder,
    connectionId: null,
    repo: null,
    path: rig.root
  })
  vi.spyOn(runtime, 'ensureStructuredAgentSessionHost').mockResolvedValue(undefined)
  vi.spyOn(runtime, 'chatTabPersonOf').mockReturnValue('owner')
  vi.spyOn(runtime, 'teammateChatTabSessionIds').mockReturnValue(new Set())
  vi.spyOn(runtime.bots, 'enabled').mockReturnValue(true)
  vi.spyOn(runtime.bots, 'list').mockImplementation(() => store.getBots())
  const { fingerprint } = await resolveWatchOwner(runtime, store, `id:${target}`)
  const bot = makeTestBot({
    chatSessionId: sessionId,
    investmentSource: { workspace: target, fingerprint, selectedAt: 1 }
  })
  store.saveBot(bot)
  onTestFinished(registerBotSources(runtime, store, () => true))
  await beginOwnerTurn(rig, sessionId)
  await expect(botMcpReviewAccess(ctx, bot, 'folder:other', () => true)).rejects.toThrow('denied')
  const review = await botMcpReviewAccess(ctx, bot, workspaceId, () => true)
  expect(review.workspace).toBe(target)
  revokeSessionCallerToken(sessionId, spawnToken)
  expect(review.current()).toBe(true)
  await expect(botMcpReviewAccess(ctx, bot, workspaceId, () => true)).rejects.toThrow()
  store.saveBot({ ...bot, investmentSource: undefined })
  expect(review.current()).toBe(false)
})
