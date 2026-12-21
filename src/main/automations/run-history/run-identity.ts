import { onceRunAllowsRetryRow } from '../../../shared/automation-once'
import { runHasEvent, type AutomationRunEvent } from '../../../shared/automation-event-triggers'
import { createHash } from 'node:crypto'
import type { Automation } from '../../../shared/automations/automation-definition'
import type {
  AutomationRun,
  AutomationRequest
} from '../../../shared/automations/history/automation-run'
import type { PersistedState } from '../../../shared/orca-profiles/persisted-state-types'

export function configuredAutomation(automation: Automation) {
  const {
    lastRunAt: _last,
    updatedAt: _updated,
    nextRunAt: _next,
    requestReceipts: _receipts,
    ...configured
  } = automation
  return configured
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

export function definitionHash(automation: Automation) {
  return digest(
    JSON.stringify(configuredAutomation(automation), (_, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : value
    )
  )
}

export function requestKey(origin: AutomationRequest, eventKey?: string): string | undefined {
  if (origin.signalId) {
    return digest(`chart:${origin.signalId}`)
  }
  if (origin.retryOfRunId) {
    return digest(`retry:${origin.retryOfRunId}`)
  }
  if (origin.requestId) {
    return digest(`manual:${origin.requestId}`)
  }
  if (eventKey) {
    return digest(`event:${eventKey}`)
  }
  return undefined
}

// One bounded record per source request. History retention cannot turn a resend into a new run.
export function rememberRequest(state: PersistedState, run: AutomationRun, key?: string): boolean {
  if (!key) {
    return false
  }
  const current = state.automations.find((a) => a.id === run.automationId)
  if (!current || current.requestReceipts?.some((r) => r.key === key)) {
    return false
  }
  const skipped = run.event?.source === 'loupist' && run.status.startsWith('skipped_')
  const requestReceipts = [
    ...(current.requestReceipts ?? []).slice(-255),
    { key, runId: run.id, ...(skipped && { dedupOnly: true as const }) }
  ]
  state.automations = state.automations.map((a) =>
    a === current ? { ...current, requestReceipts } : a
  )
  return true
}

export function findPriorRequest(
  state: PersistedState,
  automation: Automation,
  scheduledFor: number,
  trigger: AutomationRun['trigger'],
  event: AutomationRunEvent | undefined,
  origin: AutomationRequest,
  key?: string
) {
  const receipt =
    key &&
    state.automations
      .find((a) => a.id === automation.id)
      ?.requestReceipts?.find((r) => r.key === key)
  if (receipt) {
    const prior = state.automationRuns?.find(
      (r) => r.automationId === automation.id && r.id === receipt.runId
    )
    if (!prior) {
      throw new Error('This request already ran. Its history has expired.')
    }
    return prior
  }
  const existing = (state.automationRuns ?? []).find(
    (run) =>
      run.automationId === automation.id &&
      run.trigger === trigger &&
      !(automation.once && onceRunAllowsRetryRow(run)) &&
      (origin.signalId
        ? run.signalId === origin.signalId
        : origin.retryOfRunId
          ? run.retryOfRunId === origin.retryOfRunId
          : origin.requestId
            ? run.requestId === origin.requestId
            : trigger === 'event'
              ? event !== undefined && runHasEvent(run, event.key)
              : run.scheduledFor === scheduledFor)
  )
  return existing
}

export function releaseRefusedSignal(state: PersistedState, updated: AutomationRun) {
  // Release a one-shot reservation only on a definitive pre-dispatch refusal.
  if (
    updated.event?.source === 'loupist' &&
    !updated.dispatchedAt &&
    !updated.chatSessionId &&
    !updated.unconfirmed &&
    (updated.status.startsWith('skipped_') ||
      (updated.status === 'dispatch_failed' && updated.notStarted))
  ) {
    state.automations = state.automations.map((a) =>
      a.id !== updated.automationId
        ? a
        : {
            ...a,
            requestReceipts: a.requestReceipts?.map((r) =>
              r.runId === updated.id ? { ...r, dedupOnly: true } : r
            )
          }
    )
  }
}
