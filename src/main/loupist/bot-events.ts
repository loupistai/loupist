import type { BotSource } from '../../shared/loupist/bot-rules'
import { key } from './contract'
import type { Automation } from '../../shared/automations/automation-definition'
import { isSignalTrigger, validSignalAutomation } from '../../shared/automation-event-triggers'

export type BotEvent = BotSource & {
  workspace: string
  id: string
  at: number
  detail?: string
  topic?: string
  digest?: string
  automationId?: string
  projectOnly?: boolean
  rowId?: string
  current: () => boolean
}

type Receiver = {
  interested: (workspace: string, kind: BotSource['kind'], project?: string) => boolean
  deliver: (event: BotEvent) => Promise<boolean>
}
let receiver: Receiver | undefined

export function registerBotEvents(next: Receiver) {
  receiver = next
  return () => {
    if (receiver === next) {
      receiver = undefined
    }
  }
}

export function hasBotEvent(workspace: string, kind: BotSource['kind'], project?: string) {
  try {
    return receiver?.interested(workspace, kind, project) ?? false
  } catch {
    return false
  }
}

export function sendBotEvent(event: BotEvent) {
  return receiver?.deliver(event) ?? Promise.resolve(false)
}

export function publishBotEvent(event: BotEvent) {
  void sendBotEvent(event).catch(() => console.warn('[Loupist] Could not deliver a bot event.'))
}

export function sourceBinding(scope: string, source: BotSource) {
  return key('bot-source', scope, source.kind, source.target, source.sourceCreatedAt)
}

export function boundRule(automation: Automation, binding: string, legacy?: string) {
  const rule = automation.on?.[0]
  return rule &&
    isSignalTrigger(rule) &&
    (rule.binding === binding ||
      (legacy !== undefined && !rule.origin && rule.binding === legacy)) &&
    validSignalAutomation(automation, rule)
    ? rule
    : undefined
}

export function canReceive(
  automation: Automation,
  binding: string,
  event: BotEvent,
  legacy?: string
) {
  const rule = boundRule(automation, binding, legacy)
  return rule &&
    automation.enabled &&
    (!rule.single || !automation.requestReceipts?.length) &&
    (!event.automationId || automation.id === event.automationId) &&
    event.at >= automation.createdAt &&
    rule.topic === event.topic &&
    rule.digest === event.digest &&
    (event.kind !== 'program' || (rule.topic && rule.digest))
    ? rule
    : undefined
}
