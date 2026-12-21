import type { BotSource } from './loupist/bot-rules'
import type { Automation } from './automations/automation-definition'
import type { AutomationEventTrigger } from './automation-event-triggers'

/** An automation that starts only on events keeps a schedule no Orca reaches, so an older Orca never runs it. */
export const EVENT_ONLY_SCHEDULE = {
  rrule: 'FREQ=DAILY;BYHOUR=0;BYMINUTE=0',
  dtstart: Date.UTC(9999, 0, 1)
} as const

export function chartSignalOnly(automation: Pick<Automation, 'dtstart' | 'once' | 'bot'>): boolean {
  return !automation.once && !automation.bot && automation.dtstart === EVENT_ONLY_SCHEDULE.dtstart
}

export function hasAutomationSchedule(automation: Pick<Automation, 'dtstart'>): boolean {
  return automation.dtstart < EVENT_ONLY_SCHEDULE.dtstart
}

/** A host-owned subscription. The binding identifies a local grant, never a connector. */
export type AutomationSignalTrigger = {
  id: string
  source: 'loupist'
  event: 'signal'
  binding: string
  origin?: { kind: BotSource['kind']; workspace?: string; project?: string }
  topic?: string
  digest?: string
  single?: true
}

export function isHostLocalEventSource(
  source: string | undefined
): source is AutomationSignalTrigger['source'] {
  return source === 'loupist'
}

export function isSignalTrigger(
  trigger: AutomationEventTrigger
): trigger is AutomationSignalTrigger {
  return isHostLocalEventSource(trigger.source)
}

export function hasSignalTrigger(automation: { on?: readonly { source: string }[] }): boolean {
  return automation.on?.some((trigger) => isHostLocalEventSource(trigger.source)) === true
}

export function signalClaimed(automation: Pick<Automation, 'requestReceipts'>) {
  return automation.requestReceipts?.some((receipt) => !receipt.dedupOnly) === true
}

export function validSignalAutomation(
  automation: Automation,
  rule: AutomationSignalTrigger
): boolean {
  const bot = automation.bot
  return (
    automation.on?.length === 1 &&
    rule.event === 'signal' &&
    typeof rule.id === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(rule.id) &&
    typeof rule.binding === 'string' &&
    /^[0-9a-f]{64}$/.test(rule.binding) &&
    (rule.digest === undefined ||
      (typeof rule.digest === 'string' && /^[0-9a-f]{64}$/.test(rule.digest))) &&
    (rule.topic === undefined ||
      (typeof rule.topic === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(rule.topic))) &&
    (rule.single === undefined || rule.single === true) &&
    !!bot?.botId &&
    bot.runsIn === 'new' &&
    bot.resultsTo === 'chat' &&
    bot.letBotReact === false &&
    !bot.chat &&
    !bot.home &&
    !bot.agentSetup &&
    !automation.once &&
    !automation.precheck &&
    !automation.runInBackground &&
    automation.executionTargetType === 'local' &&
    automation.schedulerOwner === 'local_host_service' &&
    automation.workspaceMode === 'existing' &&
    !!automation.workspaceId &&
    automation.dtstart === EVENT_ONLY_SCHEDULE.dtstart &&
    automation.rrule === EVENT_ONLY_SCHEDULE.rrule
  )
}
