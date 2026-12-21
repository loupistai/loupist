import { signalClaimed, isHostLocalEventSource } from '../../shared/automation-signals'
import type {
  AutomationTriggerRunContext,
  EventAdmission,
  EventStartGate
} from './automation-trigger-runs'
import {
  hasSignalTrigger,
  isSignalTrigger,
  MAX_AUTOMATION_EVENT_TEXT_LENGTH,
  validSignalAutomation,
  type AutomationRunEvent
} from '../../shared/automation-event-triggers'
import type { Automation } from '../../shared/automations/automation-definition'
import type { AutomationRun } from '../../shared/automations/history/automation-run'
import { missedBeyondGrace, recordMissedRun } from './dispatch/dispatch-refusal'

const SIGNAL_FIELDS = new Set(['source', 'event', 'triggerId', 'key', 'occurredAt', 'text'])

/** Only the live producer can authorize a run. No stored event can recreate that permission. */
function acceptsBotSignal(
  automation: Automation,
  event: AutomationRunEvent,
  current: (() => boolean) | undefined
): boolean {
  const rule = automation.on?.find(isSignalTrigger)
  if (
    !rule ||
    !automation.enabled ||
    !validSignalAutomation(automation, rule) ||
    !isHostLocalEventSource(event.source) ||
    event.event !== rule.event ||
    event.triggerId !== rule.id ||
    typeof event.key !== 'string' ||
    !event.key ||
    !Number.isSafeInteger(event.occurredAt) ||
    event.occurredAt < automation.createdAt ||
    event.occurredAt > Date.now() ||
    !Object.keys(event).every((field) => SIGNAL_FIELDS.has(field)) ||
    (event.text !== undefined &&
      (typeof event.text !== 'string' || event.text.length > MAX_AUTOMATION_EVENT_TEXT_LENGTH))
  ) {
    return false
  }
  try {
    return current?.() === true
  } catch {
    return false
  }
}

export function signalLaunchAllowed(
  automation: Automation,
  run: AutomationRun,
  current: (() => boolean) | undefined
): boolean {
  if (!hasSignalTrigger(automation) && !isHostLocalEventSource(run.event?.source)) {
    return true
  }
  return (
    run.trigger === 'event' &&
    !!run.event &&
    acceptsBotSignal(automation, run.event, current) &&
    !expired(automation, run.event)
  )
}

function expired(automation: Automation, event: AutomationRunEvent) {
  return missedBeyondGrace({
    automation,
    scheduledFor: event.occurredAt,
    now: Date.now(),
    wakeGateDelayMs: 0
  })
}

export async function admitBotSignal(
  ctx: AutomationTriggerRunContext,
  automation: Automation,
  event: AutomationRunEvent,
  gate: EventStartGate | undefined
): Promise<EventAdmission | null> {
  const rule = automation.on?.find(isSignalTrigger)
  if (
    !gate ||
    !rule ||
    (rule.single && signalClaimed(automation)) ||
    !acceptsBotSignal(automation, event, gate.current)
  ) {
    return null
  }
  const target = ctx.resolveTarget(automation)
  const refusal = await ctx.describeRefusal(target)
  const reserved = refusal || expired(automation, event) ? null : await gate.reserve(automation)
  const latest = ctx.store.listAutomations().find((row) => row.id === automation.id)
  if (
    !latest ||
    latest.updatedAt !== automation.updatedAt ||
    !acceptsBotSignal(latest, event, gate.current)
  ) {
    return null
  }
  // A refusal can precede source validation. Only keep the event identity for deduplication.
  const { text: _text, ...receipt } = event
  const scheduledFor = event.occurredAt
  if (expired(latest, event)) {
    return {
      run: await recordMissedRun({ runs: ctx.runs, automation, scheduledFor, event: receipt })
    }
  }
  const failure =
    refusal ??
    (reserved && 'refused' in reserved && reserved.reason ? { error: reserved.reason } : null)
  if (failure) {
    const prior = await ctx.runs.repeatSkip(automation.id, failure.error, scheduledFor, receipt)
    if (prior) {
      return { run: prior }
    }
    if (!acceptsBotSignal(automation, event, gate.current)) {
      return null
    }
    const skipped = await ctx.runs.createRun(automation, scheduledFor, 'event', receipt)
    const run =
      skipped.status !== 'pending'
        ? skipped
        : await ctx.runs.updateRun({
            runId: skipped.id,
            status: 'skipped_unavailable',
            workspaceId: automation.workspaceId,
            ...failure
          })
    return { run }
  }
  if (
    !reserved ||
    !('event' in reserved) ||
    reserved.event.key !== event.key ||
    reserved.event.occurredAt !== scheduledFor ||
    !acceptsBotSignal(latest, reserved.event, gate.current)
  ) {
    return null
  }
  const run = await ctx.runs.createRun(
    automation,
    event.occurredAt,
    'event',
    reserved.event,
    reserved.runId
  )
  gate.created(run)
  return { run, launch: { automation, target } }
}
