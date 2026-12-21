import type { AutomationRun } from '../../shared/automations/history/automation-run'
import { definitionHash } from '../automations/run-history/run-identity'
import { signalClaimed } from '../../shared/automation-signals'
import type { AutomationSignalTrigger } from '../../shared/automation-signals'
import type { Bot } from '../../shared/bot-types'
import type { BotSource } from '../../shared/loupist/bot-rules'
import type { Access } from './workspace-access'
import { chartScope } from './investment-storage'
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

export type Delivery = 'limited' | 'recorded' | 'unavailable'
type Receiver = {
  interested: (workspace: string, kind: BotSource['kind'], project?: string) => boolean
  deliver: (event: BotEvent) => Promise<Delivery>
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
  return receiver?.deliver(event) ?? Promise.resolve<Delivery>('unavailable')
}

export function publishBotEvent(event: BotEvent) {
  void sendBotEvent(event).catch(() => console.warn('[Loupist] Could not deliver a bot event.'))
}

export function sourceBinding(scope: string, source: BotSource) {
  return key('bot-source', scope, source.kind, source.target, source.sourceCreatedAt)
}

export function sourceBindings(
  a: Pick<Access, 'workspace' | 'project' | 'instance' | 'cwd' | 'owner'>,
  source: BotSource
) {
  const { kind } = source
  const scope = chartScope(a.project, a.workspace, a.instance, a.cwd)
  const projectWide =
    kind === 'watchlist' || kind === 'world' || kind === 'lens' || kind === 'portfolio'
  return {
    binding: sourceBinding(projectWide ? a.project : scope, source),
    legacy: projectWide ? sourceBinding(scope, source) : undefined,
    origin:
      projectWide && !a.owner.id.startsWith('[')
        ? { kind, project: a.owner.id }
        : { kind, workspace: a.workspace }
  }
}

export function matchesSignalOrigin(
  bot: Pick<Bot, 'projectId' | 'investmentSource'>,
  origin: AutomationSignalTrigger['origin']
) {
  if (!bot.investmentSource || !origin) {
    return false
  }
  return origin.project !== undefined
    ? origin.project === bot.projectId
    : origin.workspace === bot.investmentSource.workspace
}

export function boundRule(automation: Automation, binding: string, legacy?: string) {
  const rule = automation.on?.[0]
  return rule &&
    isSignalTrigger(rule) &&
    (rule.binding === binding ||
      (legacy !== undefined && !rule.origin?.project && rule.binding === legacy)) &&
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
    (!rule.single || !signalClaimed(automation)) &&
    (!event.automationId || automation.id === event.automationId) &&
    event.at >= automation.createdAt &&
    rule.topic === event.topic &&
    rule.digest === event.digest &&
    (event.kind !== 'program' || (rule.topic && rule.digest))
    ? rule
    : undefined
}

export function admittedDraftTask(
  automation: Automation | undefined,
  run: Pick<AutomationRun, 'id' | 'definitionHash'> | null | undefined,
  action: 'portfolio-draft' | 'lens-check'
) {
  if (!automation || !run?.definitionHash || !savedDraftTask(automation.prompt, action)) {
    return false
  }
  // Dispatch turns off its own one-shot rule while the admitted work continues.
  const spent =
    !automation.enabled &&
    automation.on?.some((t) => isSignalTrigger(t) && t.single) &&
    automation.requestReceipts?.some((r) => r.runId === run.id && !r.dedupOnly)
  return (
    run.definitionHash === definitionHash(spent ? { ...automation, enabled: true } : automation)
  )
}

// Only the saved task can opt a brief into drafts. Event text never participates.
export function savedDraftTask(
  prompt: string | undefined,
  action: 'portfolio-draft' | 'lens-check'
) {
  return (
    prompt
      ?.split(/\r?\n/)
      .some(
        (line) =>
          line.trim() ===
          (action === 'portfolio-draft' ? 'Allow: portfolio propose' : 'Allow: lens check upsert')
      ) === true
  )
}
