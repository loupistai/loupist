import { expect, it } from 'vitest'
import type { Automation } from '../../../shared/automations/automation-definition'
import { getDefaultPersistedState } from '../../../shared/orca-profiles/constants'
import { createAutomationRun, type AutomationRunOperations } from './automation-run-operations'

const slot = Date.parse('2026-11-30T09:30:00Z')

const automation: Automation = {
  id: 'a1',
  name: 'Every half hour',
  prompt: 'Check',
  precheck: null,
  agentId: 'claude',
  projectId: 'r1',
  executionTargetType: 'local',
  executionTargetId: 'local',
  schedulerOwner: 'local_host_service',
  workspaceMode: 'existing',
  workspaceId: 'r1::wt1',
  baseBranch: null,
  reuseSession: false,
  rrule: '*/30 * * * *',
  dtstart: slot,
  timezone: 'UTC',
  timezoneExplicit: true,
  enabled: true,
  nextRunAt: slot,
  missedRunPolicy: 'run_once_within_grace',
  missedRunGraceMinutes: 720,
  createdAt: slot,
  updatedAt: slot
}

it('keeps a scheduled run distinct from a Run Now row at the same timestamp', () => {
  const operations: AutomationRunOperations = {
    state: getDefaultPersistedState('/home/test'),
    flush: () => {},
    recordManualRun: () => {},
    getWorkspaceDisplayName: () => null
  }

  const manual = createAutomationRun(operations, automation, slot, 'manual')
  const scheduled = createAutomationRun(operations, automation, slot, 'scheduled')

  expect(scheduled.id).not.toBe(manual.id)
  expect(scheduled.trigger).toBe('scheduled')
  expect(createAutomationRun(operations, automation, slot, 'scheduled').id).toBe(scheduled.id)
})

it('does not admit a resent signal when its run has expired from visible history', () => {
  const operations: AutomationRunOperations = {
    state: { ...getDefaultPersistedState('/home/test'), automations: [automation] },
    flush: () => {},
    recordManualRun: () => {},
    getWorkspaceDisplayName: () => null
  }
  const receive = (signalId: string, at: number) =>
    createAutomationRun(operations, automation, at, 'event', undefined, undefined, undefined, {
      signalId
    })
  const first = receive('s1', slot)
  expect(receive('s1', slot + 1).id).toBe(first.id)
  expect(receive('s2', slot).id).not.toBe(first.id)
  operations.state = JSON.parse(JSON.stringify({ ...operations.state, automationRuns: [] }))
  expect(() => receive('s1', slot + 2)).toThrow('history has expired')
  expect(operations.state.automationRuns).toHaveLength(0)
})
