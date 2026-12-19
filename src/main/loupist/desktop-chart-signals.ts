import {
  acceptsWorkspaceSignal,
  canWakeFromSignal
} from '../../shared/automations/workspace-signal'
import type { ChartResult, ChartSignalLink } from '../../shared/chart'
import { isProgramBackground } from './program-mode'
import type { ChartRequest } from '../../shared/rpc-contract/chart-params'
import type { mainProcessState } from '../startup/main-process-state'
import { requireThat } from './contract'
import { focused } from './desktop-controls'

export function createChartSignals(state: typeof mainProcessState) {
  let starts: number[] = []
  type Outcome = NonNullable<NonNullable<ChartSignalLink['lastWake']>['outcome']>
  const results = new Map<string, Outcome>()
  function note(signalId: string, outcome: Outcome) {
    results.set(signalId, outcome)
    if (results.size > 256) {
      results.delete(results.keys().next().value!)
    }
  }
  async function wake(id: string, signalId: string, workspace: string) {
    const { store, core } = state
    const now = Date.now()
    starts = starts.filter((at) => now - at < 60_000)
    if (!store || !core.automations?.wakeGate.settled()) {
      return note(signalId, 'unavailable')
    }
    if (starts.length >= 8) {
      return note(signalId, 'limited')
    }
    const automation = store.listAutomations().find((entry) => entry.id === id)
    if (!automation || !acceptsWorkspaceSignal(automation, workspace)) {
      return note(signalId, 'unavailable')
    }
    if (isProgramBackground() && !automation.runInBackground) {
      return note(signalId, 'background')
    }
    if (!canWakeFromSignal(store.listAutomationRuns(id), now)) {
      return note(signalId, 'busy')
    }
    store.assertAutomationOwnerFence({
      id,
      expectedOwner: { selector: { kind: 'self' } },
      operation: 'execute'
    })
    starts.push(now)
    // runNow writes the pending row before its first await, closing concurrent admission.
    await core.automations.runNow(id, undefined, 'event', { signalId })
    note(signalId, 'recorded')
  }

  return {
    check({ command }: ChartRequest, author: 'user' | 'agent', workspace: string) {
      if (command.action !== 'study-update' || command.signal === undefined) {
        return
      }
      requireThat(author === 'user', 'denied')
      if (command.signal) {
        focused()
        const automation = state.core.runtime?.showAutomation(command.signal.automationId, {
          selector: { kind: 'self' }
        })
        requireThat(
          automation && acceptsWorkspaceSignal(automation, workspace),
          'Automation unavailable'
        )
      }
    },
    reconcile(links?: ChartSignalLink[]) {
      for (const link of links ?? []) {
        if (!link.lastWake) {
          continue
        }
        let recorded: Set<string | undefined> | undefined
        for (const request of [link.lastWake, ...(link.earlierWakes ?? [])]) {
          const known = results.get(request.signalId)
          if (known && known !== 'unconfirmed') {
            request.outcome = known
            continue
          }
          try {
            recorded ??= new Set(
              state.store?.listAutomationRuns(link.automationId).map((run) => run.signalId)
            )
          } catch {
            // History may be offline after the chart transaction has already committed.
            recorded = new Set()
          }
          request.outcome = recorded.has(request.signalId) ? 'recorded' : 'unconfirmed'
        }
      }
    },
    publish(signals: ChartResult['signals'], workspace: string, current: () => boolean) {
      for (const { automationId, signalId } of signals ?? []) {
        if (!current() || state.isQuitting) {
          return
        }
        void wake(automationId, signalId, workspace).catch(() => {
          note(signalId, 'unconfirmed')
        })
      }
    }
  }
}
