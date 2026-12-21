import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  EVENT_ONLY_SCHEDULE,
  type AutomationRunEvent,
  type AutomationSignalTrigger
} from '../../shared/automation-event-triggers'
import { createBotDelivery } from '../loupist/bot-delivery'
import { definitionHash } from './run-history/run-identity'
import { admittedDraftTask, hasBotEvent, sendBotEvent, sourceBindings } from '../loupist/bot-events'
import { makeTestBot } from '../bots/bot.test-fixture'
import { connectorTriggers } from '../connector-cloud/connector-triggers'
import { closeTestStores, createStore, testState } from '../persistence/persistence-test-harness'
import { RuntimeAutomationController } from '../runtime/integrations/automations/runtime-automation-controller'
import { requireNonEventTurn } from '../runtime/rpc/methods/bots-caller-gates'
import { AutomationService } from './automation-service'

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: { isEncryptionAvailable: () => false }
}))

afterEach(async () => {
  await closeTestStores()
  rmSync(testState.dir, { recursive: true, force: true })
})

function controller(store: ReturnType<typeof createStore>) {
  const runtime = new RuntimeAutomationController(store, {
    showRepo: async () => {
      throw new Error('Unexpected repo')
    },
    showManagedWorktree: async () => {
      throw new Error('Unexpected workspace')
    }
  })
  runtime.setService(
    new AutomationService(store, {
      botDispatcher: async ({ gate, target }) => {
        gate.check()
        return {
          workspaceId: target.workspaceId,
          sessionKind: 'chat',
          chatSessionId: 'run-chat',
          terminalSessionId: null
        }
      }
    })
  )
  return runtime
}

async function localSignal(
  single: boolean,
  source?: Pick<AutomationSignalTrigger, 'binding' | 'origin'>
) {
  testState.dir = mkdtempSync(join(tmpdir(), 'loupist-bot-signal-'))
  const store = createStore()
  const group = store.createProjectGroup({
    name: 'Bots',
    parentPath: testState.dir,
    connectionId: null,
    parentGroupId: null,
    createdFrom: 'manual'
  })
  const home = store.createFolderWorkspace({ projectGroupId: group.id, folderPath: testState.dir })
  const bot = makeTestBot({ folderWorkspaceId: home.id })
  store.saveBot(bot)
  const runtime = controller(store)
  const rule: AutomationSignalTrigger = {
    id: randomUUID(),
    source: 'loupist',
    event: 'signal',
    ...(source ?? { digest: 'a'.repeat(64), binding: 'b'.repeat(64), topic: 'filing' }),
    ...(single ? { single: true } : {})
  }
  const automation = await runtime.create({
    name: 'Filings',
    prompt: 'Review new filings.',
    agentId: bot.agent,
    bot: { botId: bot.id, runsIn: 'new', resultsTo: 'chat', letBotReact: false },
    on: [rule],
    ...EVENT_ONLY_SCHEDULE
  })
  const event: AutomationRunEvent = {
    triggerId: rule.id,
    source: 'loupist',
    event: 'signal',
    key: 'one',
    occurredAt: automation.createdAt,
    text: 'New filing'
  }
  return { runtime, automation, event, rule, store }
}

function gate(event: AutomationRunEvent) {
  return {
    current: () => true,
    reserve: async () => ({ event, runId: randomUUID() }),
    created: () => {}
  }
}

it.each([true, false])(
  'a local signal deduplicates across restart (one-time = %s)',
  async (single) => {
    const {
      runtime,
      automation: { id },
      event,
      rule
    } = await localSignal(single)
    expect((await runtime.runForEvent(id, event, gate(event)))?.status).toBe('dispatched')
    await closeTestStores()
    const restored = controller(createStore())
    expect(restored.show(id).on).toEqual([rule])
    expect(connectorTriggers(restored.list())).toEqual([])
    expect(await restored.runForEvent(id, event, gate(event))).toBeNull()
    await expect(restored.runNow(id)).rejects.toThrow()
    const next = { ...event, key: 'two' }
    const result = await restored.runForEvent(id, next, gate(next))
    if (single) {
      expect(result).toBeNull()
      expect(restored.listRuns(id)).toHaveLength(1)
    } else {
      expect(result?.status).toBe('dispatched')
      expect(restored.listRuns(id)).toHaveLength(2)
    }
  }
)

it('never promotes a run to a draft writer after a change to draft permissions', async () => {
  const { automation, runtime, event } = await localSignal(false)
  const run = await runtime.runForEvent(automation.id, event, gate(event))
  const edited = { ...automation, allowPortfolioDrafts: true }
  expect(run?.definitionHash).toBeDefined()
  expect(admittedDraftTask(edited, run)).toBe(false)
  expect(admittedDraftTask(edited, { id: 'new', definitionHash: definitionHash(edited) })).toBe(
    true
  )
  expect(admittedDraftTask(automation, run)).toBe(false)
})

it('keeps only the admitted draft grant when its one-shot disables after dispatch', async () => {
  const { runtime, automation, event } = await localSignal(true)
  await runtime.update(automation.id, { allowPortfolioDrafts: true })
  const run = await runtime.runForEvent(automation.id, event, gate(event))
  if (!run) {
    throw new Error('no run')
  }
  await runtime.update(automation.id, { enabled: false })
  const spent = runtime.show(automation.id)
  expect(admittedDraftTask(spent, run)).toBe(true)
  expect(admittedDraftTask(spent, { ...run, id: 'other' })).toBe(false)
  expect(admittedDraftTask({ ...spent, prompt: 'Different task' }, run)).toBe(false)
})

it('keeps an active event from changing bot settings or memory in its run chat', async () => {
  const { runtime, automation, event, store } = await localSignal(false)
  await runtime.runForEvent(automation.id, event, gate(event))
  const host = { runtime: store }
  expect(() => requireNonEventTurn(host, 'run-chat')).toThrow('Event runs')
  expect(() => requireNonEventTurn(host, 'other-chat')).not.toThrow()
})

it('revoking the local grant after recording the run prevents dispatch', async () => {
  const {
    runtime,
    automation: { id },
    event
  } = await localSignal(false)
  let authorized = true
  const run = await runtime.runForEvent(id, event, {
    ...gate(event),
    current: () => authorized,
    created: () => {
      authorized = false
    }
  })
  expect(run?.status).toBe('skipped_unavailable')
  expect(run?.chatSessionId).toBeNull()
  expect(await runtime.runForEvent(id, event, gate(event))).toBeNull()
})

it('deduplicates refusals across restart without spending the one-shot dispatch', async () => {
  const {
    runtime,
    automation: { id },
    event,
    rule
  } = await localSignal(true)
  const run = await runtime.runForEvent(id, event, {
    ...gate(event),
    reserve: async () => ({ refused: true as const, reason: 'Rate limited' })
  })
  expect(run).toMatchObject({
    status: 'skipped_unavailable',
    error: 'Rate limited',
    chatSessionId: null
  })
  expect(run?.event?.text).toBeUndefined()
  await runtime.update(id, { name: 'Results', prompt: 'Review the results.' })
  await closeTestStores()
  const restored = controller(createStore())
  expect(restored.show(id)).toMatchObject({
    name: 'Results',
    prompt: 'Review the results.',
    on: [rule]
  })
  const next = { ...event, key: 'two' }
  expect(await restored.runForEvent(id, event, gate(event))).toBeNull()
  expect((await restored.runForEvent(id, next, gate(next)))?.status).toBe('dispatched')
  const third = { ...event, key: 'three' }
  expect(await restored.runForEvent(id, third, gate(third))).toBeNull()
  expect(restored.listRuns(id)).toHaveLength(2)
  await restored.update(id, { enabled: false })
  await restored.update(id, { enabled: true })
  expect(await restored.runForEvent(id, next, gate(next))).toBeNull()
  expect((await restored.runForEvent(id, third, gate(third)))?.status).toBe('dispatched')
})

it.each(['world', 'lens', 'portfolio'] as const)(
  'delivers %s from another workspace only in the same project',
  async (kind) => {
    const source = { kind, target: 'item' }
    const room = (workspace: string, project: string) => ({
      workspace,
      project,
      owner: { id: project, createdAt: 1 },
      instance: undefined,
      cwd: workspace,
      current: () => true
    })
    const { binding, origin } = sourceBindings(room('one', 'research'), source)
    const { runtime, automation, store } = await localSignal(false, { binding, origin })
    const stop = createBotDelivery(
      {
        store,
        isQuitting: false,
        core: {
          runtime: {
            runAutomationForEvent: runtime.runForEvent.bind(runtime),
            updateAutomation: runtime.update.bind(runtime)
          },
          automations: { wakeGate: { settled: () => true } }
        }
      },
      async (selector) => room(selector.slice(3), selector === 'id:two' ? 'research' : 'other'),
      async (a) => a.current,
      () => true,
      async () => undefined
    )
    try {
      expect(hasBotEvent('two', kind, 'other')).toBe(false)
      expect(hasBotEvent('two', kind, 'research')).toBe(true)
      const event = {
        ...source,
        workspace: 'two',
        current: () => true,
        at: automation.createdAt,
        id: 'signal'
      }
      expect(await sendBotEvent({ ...event, workspace: 'three' })).toBe('unavailable')
      expect(await sendBotEvent(event)).toBe('recorded')
      expect(runtime.listRuns(automation.id)).toMatchObject([{ status: 'dispatched' }])
      if (kind === 'world') {
        for (let i = 1; i < 8; i++) {
          await sendBotEvent({ ...event, id: String(i) })
        }
        const second = await runtime.create({
          name: 'Independent rule',
          prompt: 'Review a new source.',
          agentId: automation.agentId,
          bot: automation.bot,
          on: [{ id: randomUUID(), source: 'loupist', event: 'signal', binding, origin }],
          ...EVENT_ONLY_SCHEDULE
        })
        const next = { ...event, at: second.createdAt, id: 'next' }
        await sendBotEvent(next)
        expect(
          runtime.listRuns(automation.id).filter((r) => r.status === 'dispatched')
        ).toHaveLength(8)
        expect(
          runtime.listRuns(automation.id).filter((r) => r.status === 'skipped_unavailable')
        ).toHaveLength(1)
        expect(runtime.listRuns(second.id)).toMatchObject([{ status: 'dispatched' }])
        await runtime.update(second.id, { enabled: false })
        await sendBotEvent({ ...next, id: 'after-pause' })
        expect(runtime.listRuns(second.id)).toHaveLength(1)
      }
    } finally {
      stop()
    }
  }
)
