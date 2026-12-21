import type { Automation } from './automation-definition'
import { isFinalAutomationRunStatus, type AutomationRun } from './history/automation-run'

export function acceptsWorkspaceSignal(automation: Automation, workspace: string) {
  return (
    automation.enabled &&
    !automation.bot &&
    !automation.once &&
    automation.workspaceMode === 'existing' &&
    automation.workspaceId === workspace &&
    automation.executionTargetType === 'local' &&
    automation.schedulerOwner === 'local_host_service'
  )
}

export function canWakeFromSignal(
  runs: readonly Pick<AutomationRun, 'status' | 'trigger' | 'createdAt'>[],
  now: number
) {
  return !runs.some(
    (run) =>
      !isFinalAutomationRunStatus(run.status) ||
      (run.trigger === 'event' &&
        run.status !== 'skipped_unavailable' &&
        now - run.createdAt < 5 * 60_000)
  )
}
