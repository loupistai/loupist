import type { AgentStatusIpcPayload } from '../../../shared/agent-status/contracts/agent-status-ipc-payload'
import {
  lifecycle,
  bounded,
  LifecycleError,
  type LifecycleImpact
} from '../../core-desktop/lifecycle-coordinator'
import { fullAppWindows, mainWindow } from '../../window/app-window-registry'
import {
  getWindowCloseInFlight,
  inspectUpdateDrafts,
  prepareRendererForUpdate
} from '../../window/renderer-relays/native-unload-coordinator'
import { readUpdateRestartImpact } from '../../runtime/hosts/management/update-restart-impact'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { mainProcessState } from '../../startup/main-process-state'
import { activeLocalTurns } from './update-agent-activity'
import type { ReviewInterruptions } from './release-source'
import { traceLifecycle } from './update-trace'

export type ConsentHooks = {
  agents(): readonly AgentStatusIpcPayload[]
  settled(): Promise<void>
  sealWrites(): Promise<() => void>
  preserveState(): Promise<void>
  verifyHost(): Promise<void>
  verifyHostFast?: () => Promise<void>
  handoff: (
    version: string,
    digest?: string
  ) => (phase: 'requested' | 'ready' | 'uncertain' | 'rollback') => Promise<void>
}

type Interrupt = Extract<LifecycleImpact, { severity: 'confirm-interrupt' }>
const manual = 'manual-update'

function sessions(hooks: ConsentHooks, intent: 'manual-update' | 'unattended-auto') {
  const impact = readUpdateRestartImpact()
  const turns = activeLocalTurns(hooks.agents())
  const runs = mainProcessState.store?.listAutomationRuns() ?? []
  const items: LifecycleImpact[] = []
  const localTerminalCount = impact.terminalPtyIds.length
  const sshTerminalCount = impact.plainSshTerminals?.length ?? 0
  if (intent === 'unattended-auto') {
    if (localTerminalCount || sshTerminalCount) {
      items.push({ severity: 'auto-only', code: 'terminal' })
    }
  } else {
    if (localTerminalCount > 0) {
      items.push({
        severity: 'confirm-interrupt',
        code: 'terminal',
        label: String(localTerminalCount),
        id: `local:${localTerminalCount}`
      })
    }
    if (sshTerminalCount > 0) {
      items.push({
        severity: 'confirm-interrupt',
        code: 'ssh',
        label: String(sshTerminalCount),
        id: `ssh:${sshTerminalCount}`
      })
    }
  }
  if (impact.chats.length) {
    items.push({ severity: 'auto-only', code: 'warm-chat' })
  }
  if (fullAppWindows().length > 1) {
    items.push({ severity: 'auto-only', code: 'windows' })
  }
  for (const run of runs) {
    if (run.unconfirmed || run.waiting) {
      continue
    }
    if (
      run.status === 'dispatching' ||
      (run.status === 'dispatched' &&
        run.terminalPtyId &&
        impact.terminalPtyIds.includes(run.terminalPtyId))
    ) {
      items.push({
        severity: 'confirm-interrupt',
        code: 'automation',
        label: run.title,
        id: run.id
      })
    }
  }
  for (const row of turns) {
    items.push({
      severity: 'confirm-interrupt',
      code: 'agent',
      label: row.agentType ?? row.paneKey.slice(-8),
      id: `${row.paneKey}:${row.runId ?? row.executionId ?? row.paneKey}`
    })
  }
  return items
}

async function activeChats(): Promise<Interrupt[]> {
  const host = getStructuredAgentSessionHost()
  if (!host) {
    return []
  }
  const runs = mainProcessState.store?.listAutomationRuns() ?? []
  const chats = host.reads.agentsStoppedByQuit()
  const work = await Promise.all(
    chats.map(async (chat) => {
      const current = await host.reads.currentWorkAtRest(chat.sessionId)
      if (
        !current?.activeTurn() &&
        !current?.working() &&
        !current?.owesAnySend() &&
        !current?.hasActionablePrompt()
      ) {
        return
      }
      const run = runs.find(
        (run) =>
          run.chatSessionId === chat.sessionId && run.status === 'dispatched' && !run.unconfirmed
      )
      const item: Interrupt = {
        severity: 'confirm-interrupt',
        code: run ? 'automation' : current.hasActionablePrompt() ? 'approval' : 'agent',
        label: run?.title || chat.title || chat.agent || chat.sessionId.slice(-8),
        id: `${chat.sessionId}:${current.activeTurnId()}`
      }
      return item
    })
  )
  return work.filter((item): item is Interrupt => !!item)
}

function interruptions() {
  const facts = lifecycle.inspect(manual)
  const blocker = facts.find((i) => i.severity === 'hard-safety')
  if (blocker) {
    throw new LifecycleError(blocker.code)
  }
  return facts.filter((i): i is Interrupt => i.severity === 'confirm-interrupt')
}

export function captureUpdateConsent() {
  const main = mainWindow()
  const windows = fullAppWindows().map(({ window }) => ({
    window,
    frame: window.webContents.mainFrame,
    drafts: new Array<string>()
  }))
  const approved = new Set<string>()
  const rollback: (() => void)[] = []
  const identity = (i: Interrupt) => JSON.stringify([i.code, i.id, i.label])
  const current = () => {
    if (
      !main ||
      main !== mainWindow() ||
      !windows.length ||
      mainProcessState.isQuitting ||
      windows.length !== fullAppWindows().length ||
      windows.some(
        ({ window, frame }) =>
          window.isDestroyed() ||
          window.webContents.isDestroyed() ||
          window.webContents.isCrashed() ||
          window.webContents.mainFrame !== frame ||
          getWindowCloseInFlight(window.webContents)
      )
    ) {
      throw new LifecycleError('checkpoint')
    }
  }
  const validate = (items: Interrupt[]) => {
    current()
    if (items.some((i) => !approved.has(identity(i)))) {
      throw new LifecycleError('changed')
    }
  }
  return {
    async review(ask: ReviewInterruptions) {
      current()
      const items = interruptions()
      const chats = await bounded(activeChats(), 10000, 'checkpoint')
      items.push(...chats)
      await Promise.all(
        windows.map(async (entry, index) => {
          entry.drafts = await inspectUpdateDrafts(entry.window.webContents)
          for (const draft of entry.drafts) {
            items.push({
              severity: 'confirm-interrupt',
              code: draft === 'settings' ? 'settings' : 'chart',
              id: String(entry.window.id),
              label: `#${index + 1}`
            })
          }
        })
      )
      current()
      for (const item of items) {
        approved.add(identity(item))
      }
      if (
        items.length &&
        !(await ask(
          items.map(({ code, label }) => ({
            code,
            label: label.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 128)
          }))
        ))
      ) {
        return false
      }
      validate(interruptions())
      traceLifecycle('approved', items.length)
      return true
    },
    async checkpoint() {
      const results = await Promise.allSettled(
        windows.map(async ({ window, drafts }) => {
          const cancel = await prepareRendererForUpdate(window.webContents, drafts)
          if (!cancel) {
            throw new LifecycleError('checkpoint')
          }
          rollback.push(cancel)
        })
      )
      if (results.some((r) => r.status === 'rejected')) {
        throw new LifecycleError('checkpoint')
      }
      traceLifecycle('prepared', windows.length)
    },
    validate: () => validate(interruptions()),
    recheck: async () => validate(await bounded(activeChats(), 10000, 'checkpoint')),
    rollback: () => {
      for (const release of rollback) {
        release()
      }
    }
  }
}

export function registerSessionImpacts(hooks: ConsentHooks) {
  return lifecycle.register({
    inspect: (intent) =>
      intent === 'manual-update' || intent === 'unattended-auto' ? sessions(hooks, intent) : []
  })
}
