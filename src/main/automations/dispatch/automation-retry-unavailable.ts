import type { AutomationTriggerRunContext } from '../automation-trigger-runs'
import type { Automation } from '../../../shared/automations/automation-definition'
import { hasUnsettledRun, mayRunHere } from '../run-history/run-admission'
import { definitionHash } from '../run-history/run-identity'
import { missedBeyondGrace } from './dispatch-refusal'

/** A newer slot always takes priority. No post-launch or ambiguous failure is eligible. */
export async function retryUnavailableHost(
  ctx: AutomationTriggerRunContext,
  automation: Automation,
  now: number
) {
  const runs = ctx.store.listAutomationRuns(automation.id)
  const source = runs[0]
  if (
    !source ||
    source.trigger !== 'scheduled' ||
    source.status !== 'skipped_unavailable' ||
    source.errorCode !== 'noDispatchHost' ||
    source.retryOfRunId ||
    source.dispatchedAt != null ||
    source.launchedAt != null ||
    source.unconfirmed ||
    (source.occurrenceCount ?? 1) !== 1 ||
    source.definitionHash !== definitionHash(automation) ||
    now - source.createdAt < 60_000 ||
    automation.nextRunAt <= now ||
    hasUnsettledRun(runs) ||
    missedBeyondGrace({ automation, scheduledFor: source.scheduledFor, now, wakeGateDelayMs: 0 })
  ) {
    return
  }
  const target = ctx.resolveTarget(automation)
  if (await ctx.describeRefusal(target)) {
    return
  }
  const current = ctx.store.listAutomations().find((a) => a.id === automation.id)
  if (
    !current ||
    !mayRunHere(current, ctx) ||
    definitionHash(current) !== source.definitionHash ||
    ctx.store.listAutomationRuns(automation.id)[0]?.id !== source.id ||
    current.nextRunAt <= Date.now()
  ) {
    return
  }
  const run = await ctx.runs.createRun(
    automation,
    source.scheduledFor,
    'scheduled',
    undefined,
    undefined,
    undefined,
    { retryOfRunId: source.id, originalScheduledFor: source.scheduledFor, attempt: 2 }
  )
  if (run.status === 'pending') {
    ctx.launch(automation, run, target)
  }
}
