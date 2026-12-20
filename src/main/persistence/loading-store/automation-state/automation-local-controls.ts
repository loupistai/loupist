import { isFinalAutomationRunStatus } from '../../../../shared/automations/history/automation-run'
import { definitionHash } from '../../../automations/run-history/run-identity'
import type { WriteFlushBarrierOperations } from '../profile-writing/write-flush-barriers'
import {
  type AutomationPersistence,
  getAutomationDefinitionOperations,
  getAutomationRunOperations
} from './automation-persistence'
import { replaceAutomationRunById } from './automation-runs-change-tracker'

type LocalControl =
  | { reviewedRunId: string }
  | { retryUnavailable: boolean }
  | { runInBackground: boolean }

export function localAutomationControlTarget(store: AutomationPersistence, id: string) {
  const automation = store.assertAutomationOwnerFence({
    id,
    expectedOwner: { selector: { kind: 'self' } },
    operation: 'execute'
  })
  if (
    getAutomationDefinitionOperations(store).storageAuthority !== 'desktop' ||
    automation.executionTargetType !== 'local' ||
    automation.schedulerOwner !== 'local_host_service' ||
    automation.bot ||
    automation.once
  ) {
    throw new Error('denied')
  }
  return {
    id,
    enabled: automation.enabled,
    updatedAt: automation.updatedAt,
    hash: definitionHash(automation)
  }
}

// Local approvals cannot be set by a general automation edit.
export async function updateLocalAutomationControl(
  store: AutomationPersistence & Pick<WriteFlushBarrierOperations, 'flushPendingOrThrowAsync'>,
  expected: ReturnType<typeof localAutomationControlTarget>,
  change: LocalControl
) {
  const current = localAutomationControlTarget(store, expected.id)
  if (
    current.hash !== expected.hash ||
    ('runInBackground' in change && change.runInBackground && !current.enabled)
  ) {
    throw new Error('stale')
  }
  if ('reviewedRunId' in change) {
    const ops = getAutomationRunOperations(store)
    const prev = ops.state.automationRuns
    const run = prev?.find((r) => r.automationId === current.id && r.id === change.reviewedRunId)
    if (!run?.unconfirmed || run.reviewedAt || !isFinalAutomationRunStatus(run.status)) {
      throw new Error('stale')
    }
    const { nextRuns, delta } = replaceAutomationRunById(prev, run.id, {
      ...run,
      reviewedAt: Date.now()
    })
    ops.state.automationRuns = nextRuns
    ops.recordAutomationRunsDelta?.(delta, prev, nextRuns)
    ops.flush({ touchedAutomations: false })
  } else {
    const { state, flush } = getAutomationDefinitionOperations(store)
    const patch =
      'retryUnavailable' in change
        ? { retryUnavailable: change.retryUnavailable }
        : { runInBackground: change.runInBackground }
    state.automations = state.automations.map((a) =>
      a.id === current.id ? { ...a, ...patch, updatedAt: Date.now() } : a
    )
    flush()
  }
  await store.flushPendingOrThrowAsync({ trackedOnly: true })
}
