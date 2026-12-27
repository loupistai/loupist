import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentJournalSubmissionKey } from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalSnapshot } from '../../../shared/agent-session/journal/agent-session-journal-types'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import { makeTestBot } from '../../bots/bot.test-fixture'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { observeRuntimeAutomationChatRun } from '../launch/automation-chat-session-reuse'
import { automationRunOperationId } from '../launch/automation-run-operation'
import { definitionHash } from '../run-history/run-identity'
// Loaded up front: the code under test imports it lazily, and a cold load outlasts the wait.
import './runtime-bot-run-observer'

const BOT = makeTestBot({
  id: 'bot-1',
  name: 'Ada',
  chatSessionId: 'home-1',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: false }
})

function testAutomation(fields: Partial<Automation>): Automation {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test automation carries only the fields read by bot run delivery.
  return fields as Automation
}

function testJournal(snapshot: Record<string, unknown>): AgentJournalSnapshot {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test snapshot carries only the journal fields read by send-turn attribution.
  return snapshot as unknown as AgentJournalSnapshot
}

describe('observeRuntimeAutomationChatRun mid-turn restart delivery', () => {
  afterEach(() => {
    setStructuredAgentSessionHost(null)
  })

  function restart(target: NonNullable<Automation['bot']>, original = target) {
    const automation = testAutomation({
      id: 'auto-1',
      name: 'Daily report',
      prompt: 'Summarize today.',
      enabled: true,
      dtstart: 1_000,
      bot: target
    })
    const run: AutomationRun = {
      id: 'run-restart-1',
      automationId: 'auto-1',
      definitionHash: definitionHash({ ...automation, bot: original }),
      title: 'Daily report',
      scheduledFor: 1_000,
      status: 'dispatched',
      trigger: 'scheduled',
      workspaceId: 'ws-1',
      sessionKind: 'chat',
      chatSessionId: 'chat-restart-1',
      terminalSessionId: null,
      terminalPaneKey: null,
      terminalPtyId: null,
      outputSnapshot: null,
      precheckResult: null,
      usage: null,
      error: null,
      startedAt: 1_000,
      dispatchedAt: 1_000,
      createdAt: 1_700_000_000_000
    }
    const messageId = automationRunOperationId(run, 'run-message')
    let turnState: 'running' | 'completed' = 'running'
    let emitCompletion: (() => void) | undefined
    const released: string[] = []

    const snapshot = (): AgentJournalSnapshot =>
      testJournal({
        sessionId: 'chat-restart-1',
        cursor: { epoch: 'e', sequence: 1 },
        submissions: [
          {
            clientMessageId: messageId,
            fence: 1,
            payloadFingerprint: 'fp-1',
            dispatchState: 'accepted',
            providerItemId: null,
            reason: null
          }
        ],
        items: [
          {
            itemId: 'turn-1',
            body: {
              kind: 'turn',
              turnId: 'turn-1',
              state: turnState,
              ...(turnState === 'completed' ? { outcome: 'success' } : {}),
              userItemId: agentJournalSubmissionKey(messageId)
            }
          },
          ...(turnState === 'completed'
            ? [
                {
                  itemId: 'reply-1',
                  turnScope: { kind: 'turn', turnItemId: 'turn-1' },
                  body: {
                    kind: 'message',
                    role: 'assistant',
                    blocks: [{ type: 'text', text: 'All systems nominal.' }]
                  }
                }
              ]
            : [])
        ]
      })

    const journal = {
      reads: {
        submission: async () => snapshot().submissions[0],
        input: async () => ({ submissions: [] }),
        queue: async () => ({ kind: 'get' as const, card: null }),
        operationWindow: async () => ({ snapshot: snapshot() })
      },
      queuedMessages: {
        get: async () => null,
        pauses: async () => []
      }
    }

    const host = {
      deps: {
        store: {
          getConversation: () => ({ currentFence: 1 }),
          isSessionInBackground: () => false,
          listRecords: () => []
        }
      },
      conversation: async () => ({ journal }),
      journalReads: async () => journal.reads,
      currentWork: async () => ({ actionablePrompts: () => [], scope: {} }),
      subscribe: async () => () => {},
      subscribeTurnCompletions: (listener: { emit: (event: unknown) => void }) => {
        emitCompletion = () =>
          listener.emit({ type: 'completion', completion: { sessionId: 'chat-restart-1' } })
        return () => {}
      },
      releaseIdleSession: async (sessionId: string) => {
        released.push(sessionId)
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub implements the host methods used by bot restart observation.
    setStructuredAgentSessionHost(host as never)

    const rawRuntime = {
      bots: { list: () => [BOT] },
      ensureStructuredAgentSessionHost: async () => {},
      openAgentSessionRecordStore: async () => ({
        getOperationRow: () => undefined,
        getConversation: () => ({ provider: 'claude', location: { workspaceId: 'ws-1' } }),
        listRecords: () => []
      }),
      getOrchestrationDb: () => null,
      getExternalConversationSeam: () => null,
      requireStore: () => ({
        getRepos: () => [],
        getAllWorktreeMeta: () => ({}),
        getFolderWorkspaces: () => []
      })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub implements only the runtime methods used by observeRuntimeAutomationChatRun.
    const runtime = rawRuntime as unknown as OrcaRuntimeService

    const pending = observeRuntimeAutomationChatRun(
      runtime,
      run,
      automation,
      new AbortController().signal
    )
    const complete = async () => {
      await vi.waitFor(() => expect(emitCompletion).toBeDefined())
      expect(released).toEqual([])
      turnState = 'completed'
      emitCompletion!()
      return pending
    }
    return { pending, complete, released, attached: () => emitCompletion !== undefined }
  }

  const local = { botId: BOT.id, runsIn: 'new', resultsTo: 'none' } as const

  it('reattaches mid-turn, keeps the result locally and releases its own session once', async () => {
    const { complete, released } = restart(local)
    const observation = await complete()
    expect(observation.status).toBe('completed')
    expect(observation.outputSnapshot?.content).toBe('All systems nominal.')
    expect(observation.error).toBeUndefined()
    expect(released).toEqual(['chat-restart-1'])
  })

  it('keeps a hosted result local without accessing a connector or releasing a shared chat', async () => {
    const { complete, released } = restart({
      botId: BOT.id,
      runsIn: 'chat',
      resultsTo: { linearIssue: 'ENG-7' }
    })
    const observation = await complete()
    expect(observation.status).toBe('dispatch_failed')
    expect(observation.unconfirmed).toBeUndefined()
    expect(observation.error).toBe("Cloud isn't connected. The result stayed in Loupist.")
    expect(observation.outputSnapshot?.content).toBe('All systems nominal.')
    expect(released).toEqual([])
  })

  it('refuses to redirect a private result to an owner DM after an edit', async () => {
    const { pending, attached, released } = restart({ ...local, resultsTo: 'owner' }, local)
    expect(await pending).toMatchObject({ status: 'dispatch_failed', unconfirmed: true })
    expect(attached()).toBe(false)
    expect(released).toEqual([])
  })
})
