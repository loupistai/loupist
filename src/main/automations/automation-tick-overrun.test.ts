import { EVENT_ONLY_SCHEDULE } from '../../shared/automation-event-triggers'
import { getAutomationDefinitionOperations } from '../persistence/loading-store/automation-state/automation-persistence'
import { closeTestStores, createStore, testState } from '../persistence/persistence-test-harness'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AutomationService } from './automation-service'

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.dir
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`encrypted:${plaintext}`, 'utf-8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf-8').slice('encrypted:'.length)
  }
}))

const TICK_MS = 60_000

describe('a scheduler pass that outlasts the tick', () => {
  beforeEach(() => {
    testState.dir = mkdtempSync(join(tmpdir(), 'orca-automations-overrun-test-'))
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval'] })
  })

  afterEach(async () => {
    await closeTestStores()
    vi.useRealTimers()
    rmSync(testState.dir, { recursive: true, force: true })
  })

  it('isolates scheduler subscribers from failure, replacement and removal', async () => {
    const service = new AutomationService(await createStore(), { tickMs: TICK_MS })
    const log: string[] = []
    const off = service.addTickListener(() => {
      log.push('first')
      throw new Error('isolated')
    })
    service.addTickListener(() => {
      log.push('second')
    })
    service.onTick = () => log.push('legacy')
    service.start()
    try {
      await vi.advanceTimersByTimeAsync(TICK_MS)
      off()
      service.onTick = null
      await vi.advanceTimersByTimeAsync(TICK_MS)
      expect(log).toEqual(['legacy', 'first', 'second', 'second'])
    } finally {
      service.stop()
    }
  })

  it('retains only the latest waiting occurrence across restart and starts it once on completion', async () => {
    vi.setSystemTime(new Date('2026-11-09T09:00:00Z'))
    const store = createStore()
    store.addRepo({ id: 'r1', path: '/repo', displayName: 'test', badgeColor: '#fff', addedAt: 1 })
    const item = store.createAutomation({
      name: 'Brief',
      prompt: 'Check',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: 'r1::wt1',
      timezone: 'UTC',
      timezoneExplicit: true,
      rrule: '*/5 * * * *',
      dtstart: Date.now(),
      missedRunGraceMinutes: 30
    })
    const active = store.createAutomationRun(item, Date.now(), 'scheduled')
    store.updateAutomationRun({ runId: active.id, status: 'dispatched' })
    await store.flushPendingOrThrowAsync()
    await closeTestStores()
    vi.setSystemTime(new Date('2026-11-09T09:12:00Z'))
    const reopened = createStore()
    const service = new AutomationService(reopened, {
      terminalLauncher: {
        launch: async () => ({ workspaceId: 'r1::wt1', terminalSessionId: 'tab-2' }),
        available: () => true
      }
    })
    service.start()
    try {
      await vi.advanceTimersByTimeAsync(1000)
      expect(reopened.listAutomationRuns(item.id)).toHaveLength(1)
      await service.markDispatchResult({ runId: active.id, status: 'completed' })
      await vi.waitFor(() =>
        expect(reopened.listAutomationRuns(item.id)[0].status).toBe('dispatched')
      )
      await vi.advanceTimersByTimeAsync(TICK_MS)
      expect(
        reopened
          .listAutomationRuns(item.id)
          .map((r) => new Date(r.scheduledFor).toISOString().slice(11, 16))
      ).toEqual(['09:10', '09:00'])
    } finally {
      service.stop()
    }
  })

  it('persists signal-only runs and deduplicates the original request across restart', async () => {
    vi.setSystemTime(new Date('2026-11-09T09:00:00Z'))
    const store = createStore()
    store.addRepo({ id: 'r1', path: '/repo', displayName: 'test', badgeColor: '#fff', addedAt: 1 })
    const item = store.createAutomation({
      name: 'Signals',
      prompt: 'Check',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: 'r1::wt1',
      timezone: 'UTC',
      timezoneExplicit: true,
      ...EVENT_ONLY_SCHEDULE,
      missedRunGraceMinutes: 0
    })
    const signal = { signalId: 'signal-1' }
    const service = new AutomationService(store)
    const run = await service.runNow(item.id, undefined, 'event', signal)
    await vi.waitFor(() =>
      expect(store.listAutomationRuns(item.id)[0].status).toBe('skipped_unavailable')
    )
    service.stop()
    await store.flushPendingOrThrowAsync()
    await closeTestStores()
    const reopened = createStore()
    const reconnected = new AutomationService(reopened)
    const duplicate = await reconnected.runNow(item.id, undefined, 'event', signal)
    expect(duplicate.id).toBe(run.id)
    expect(reopened.listAutomationRuns(item.id)).toHaveLength(1)
    reconnected.stop()
  })

  it('retries an unavailable host just once after recovery with unchanged settings', async () => {
    vi.setSystemTime(new Date('2026-11-09T09:00:00Z'))
    const store = createStore()
    store.addRepo({ id: 'r1', path: '/repo', displayName: 'test', badgeColor: '#fff', addedAt: 1 })
    const item = store.createAutomation({
      name: 'Brief',
      prompt: 'Check',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: 'r1::wt1',
      timezone: 'UTC',
      timezoneExplicit: true,
      rrule: '*/5 * * * *',
      dtstart: Date.now(),
      missedRunGraceMinutes: 30
    })
    const { state } = getAutomationDefinitionOperations(store)
    state.automations = state.automations.map((a) => ({ ...a, retryUnavailable: true }))
    let available = false
    const service = new AutomationService(store, {
      terminalLauncher: {
        launch: async () => ({ workspaceId: 'r1::wt1', terminalSessionId: 'tab-2' }),
        available: () => available
      }
    })
    service.start()
    try {
      vi.setSystemTime(new Date('2026-11-09T09:05:00Z'))
      await vi.advanceTimersByTimeAsync(TICK_MS)
      await vi.waitFor(() =>
        expect(store.listAutomationRuns(item.id)[0].status).toBe('skipped_unavailable')
      )
      const original = store.listAutomationRuns(item.id)[0]
      available = true
      await vi.advanceTimersByTimeAsync(TICK_MS * 2)
      await vi.waitFor(() =>
        expect(store.listAutomationRuns(item.id)[0]).toMatchObject({
          status: 'dispatched',
          attempt: 2,
          retryOfRunId: original.id
        })
      )
      expect(store.listAutomationRuns(item.id)).toHaveLength(2)
    } finally {
      service.stop()
    }
  })

  // Why several: the tick's offset in the minute and the stall decide whether the catch-up pass
  // ends before or after the next minute boundary.
  it.each([
    { startAt: '08:00:30', stallMs: 70_000 },
    { startAt: '08:00:55', stallMs: 70_000 },
    { startAt: '08:00:30', stallMs: 95_000 }
  ])(
    'evaluates the tick that arrived during a pass (start $startAt, stall $stallMs ms)',
    async ({ startAt, stallMs }) => {
      vi.setSystemTime(new Date(`2026-11-09T${startAt}Z`))
      const store = await createStore()
      store.addRepo({
        id: 'r1',
        path: '/repo',
        displayName: 'test',
        badgeColor: '#fff',
        addedAt: 1
      })
      const automation = store.createAutomation({
        name: 'Every minute',
        prompt: 'Check',
        agentId: 'claude',
        projectId: 'r1',
        workspaceMode: 'existing',
        workspaceId: 'r1::wt1',
        timezone: 'UTC',
        rrule: '* * * * *',
        dtstart: new Date('2026-11-09T00:00:00Z').getTime()
      })
      // Previously saved schedules keep their original overlap behavior.
      const { state } = getAutomationDefinitionOperations(store)
      state.automations = state.automations.map(({ overlap: _overlap, ...saved }) => saved)
      const flush = store.flushPendingOrThrowAsync.bind(store)
      let stallNextRunWrite = true
      const createRun = vi.spyOn(store, 'createAutomationRun')
      vi.spyOn(store, 'flushPendingOrThrowAsync').mockImplementation(async (options) => {
        if (stallNextRunWrite && createRun.mock.calls.length > 0) {
          stallNextRunWrite = false
          // The first tick's pass is still writing its run when the second tick fires.
          // ast-grep-ignore: test-no-real-time-wait -- runs under vi.useFakeTimers; the stall elapses in fake time
          await new Promise((resolve) => setTimeout(resolve, stallMs))
        }
        return flush(options)
      })
      const service = new AutomationService(store, {
        terminalLauncher: {
          launch: vi.fn(async () => ({ workspaceId: 'wt-1', terminalSessionId: 'tab-1' })),
          available: () => true
        }
      })

      service.start()
      await vi.advanceTimersByTimeAsync(3 * TICK_MS)
      service.stop()

      const minutes = store
        .listAutomationRuns(automation.id)
        .map((run) => new Date(run.scheduledFor).toISOString().slice(11, 16))
        .sort()
      expect(minutes).toEqual(['08:01', '08:02', '08:03'])
    }
  )
})
