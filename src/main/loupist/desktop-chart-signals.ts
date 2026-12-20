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
import { boundRule, sendBotEvent, sourceBinding } from './bot-events'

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
  async function wake(
    id: string,
    signalId: string,
    workspace: string,
    objectId: string,
    current: () => boolean,
    links?: ChartSignalLink[]
  ) {
    const { store, core } = state
    const now = Date.now()
    starts = starts.filter((at) => now - at < 60_000)
    if (!store || !core.automations?.wakeGate.settled()) {
      return note(signalId, 'unavailable')
    }
    const automation = store.listAutomations().find((entry) => entry.id === id)
    if (automation?.bot) {
      if (isProgramBackground()) {
        return note(signalId, 'background')
      }
      if (!canWakeFromSignal(store.listAutomationRuns(id), now)) {
        return note(signalId, 'busy')
      }
      const closed = links?.find((link) => link.lastWake?.signalId === signalId)
      const detail = closed
        ? `Bar interval ${closed.tf}, start time ${new Date(closed.through).toISOString()}`
        : undefined
      const recorded = await sendBotEvent({
        kind: 'chart',
        target: objectId,
        workspace,
        automationId: id,
        id: signalId,
        at: now,
        current,
        detail
      })
      return note(signalId, recorded ? 'recorded' : 'unavailable')
    }
    if (starts.length >= 8) {
      return note(signalId, 'limited')
    }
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
    check(
      { command, objectId }: ChartRequest,
      author: 'user' | 'agent',
      workspace: string,
      scope: string
    ) {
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
          automation &&
            (acceptsWorkspaceSignal(automation, workspace) ||
              (automation.enabled &&
                boundRule(automation, sourceBinding(scope, { kind: 'chart', target: objectId })))),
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
              state.store
                ?.listAutomationRuns(link.automationId)
                .map((run) => (run.event?.source === 'loupist' ? run.event.key : run.signalId))
            )
          } catch {
            // History may be offline after the chart transaction has already committed.
            recorded = new Set()
          }
          request.outcome = recorded.has(request.signalId) ? 'recorded' : 'unconfirmed'
        }
      }
    },
    publish(result: ChartResult, workspace: string, objectId: string, current: () => boolean) {
      for (const { automationId, signalId } of result.signals ?? []) {
        if (!current() || state.isQuitting) {
          return
        }
        void wake(
          automationId,
          signalId,
          workspace,
          objectId,
          current,
          result.state?.signalLinks ?? result.stream?.tail?.signalLinks
        ).catch(() => {
          note(signalId, 'unconfirmed')
        })
      }
    }
  }
}
