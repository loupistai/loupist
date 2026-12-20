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
import { makeTestBot } from '../bots/bot.test-fixture'
import { connectorTriggers } from '../connector-cloud/connector-triggers'
import { closeTestStores, createStore, testState } from '../persistence/persistence-test-harness'
import { RuntimeAutomationController } from '../runtime/integrations/automations/runtime-automation-controller'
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

async function localSignal(single: boolean) {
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
    digest: 'a'.repeat(64),
    binding: 'b'.repeat(64),
    topic: 'filing',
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
  return { runtime, automation, event, rule }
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

it('editing a one-time signal after a recorded refusal cannot rearm it', async () => {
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
  expect(await restored.runForEvent(id, next, gate(next))).toBeNull()
  expect(restored.listRuns(id)).toHaveLength(1)
})
