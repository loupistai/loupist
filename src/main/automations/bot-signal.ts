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
import { missedBeyondGrace } from './dispatch/dispatch-refusal'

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
    event.source !== 'loupist' ||
    event.event !== rule.event ||
    event.triggerId !== rule.id ||
    typeof event.key !== 'string' ||
    !event.key ||
    !Number.isSafeInteger(event.occurredAt) ||
    event.occurredAt < automation.createdAt ||
    event.occurredAt > Date.now() ||
    missedBeyondGrace({
      automation,
      scheduledFor: event.occurredAt,
      now: Date.now(),
      wakeGateDelayMs: 0
    }) ||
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
  if (!hasSignalTrigger(automation) && run.event?.source !== 'loupist') {
    return true
  }
  return run.trigger === 'event' && !!run.event && acceptsBotSignal(automation, run.event, current)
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
    (rule.single && automation.requestReceipts?.length) ||
    !acceptsBotSignal(automation, event, gate.current)
  ) {
    return null
  }
  const target = ctx.resolveTarget(automation)
  if (await ctx.describeRefusal(target)) {
    return null
  }
  const reserved = await gate.reserve(automation)
  const latest = ctx.store.listAutomations().find((row) => row.id === automation.id)
  if (
    !latest ||
    !('event' in reserved) ||
    reserved.event.key !== event.key ||
    reserved.event.occurredAt !== event.occurredAt ||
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
