import { signalClaimed } from '../../shared/automation-signals'
import { areHostBotsEnabled } from '../bots/access/bot-team-policy'
import { canWakeFromSignal } from '../../shared/automations/workspace-signal'
import { randomUUID } from 'node:crypto'
import type { AutomationRunEvent } from '../../shared/automation-event-triggers'
import { isSignalTrigger } from '../../shared/automation-event-triggers'
import type { Bot } from '../../shared/bot-types'
import type { mainProcessState } from '../startup/main-process-state'
import { key, requireThat } from './contract'
import {
  canReceive,
  registerBotEvents,
  sourceBindings,
  type BotEvent,
  type Delivery
} from './bot-events'
import { admitOperation, draining } from './write-barrier'
import { isProgramBackground } from './program-mode'
import type { Access } from './workspace-access'

const notice = {
  watchlist: 'An instrument was added to the watchlist.',
  chart: 'A linked Chart Script signal switched on at a bar close.',
  world: 'A public World source changed.',
  lens: 'The linked Lens check triggered.',
  program: 'A linked My code program reported a new event.',
  portfolio: 'A new holding was added to the linked portfolio.'
}

type DeliveryRuntime = Pick<
  NonNullable<typeof mainProcessState.core.runtime>,
  'runAutomationForEvent' | 'updateAutomation'
>
type DeliveryHost = Pick<typeof mainProcessState, 'isQuitting' | 'store'> & {
  core: {
    runtime?: DeliveryRuntime | null
    automations?: { wakeGate: { settled: () => boolean } } | null
  }
}
type SignalRoom = Pick<Access, 'workspace' | 'project' | 'instance' | 'cwd' | 'owner' | 'current'>

export function createBotDelivery<Room extends SignalRoom>(
  state: DeliveryHost,
  access: (selector: string) => Promise<Room>,
  knowledge: (a: Room, bot: Bot) => Promise<() => boolean>,
  eligible: (bot: Bot) => boolean,
  fingerprint: (a: Room, target: string) => Promise<string | undefined>
) {
  const { store } = state
  const runtime = state.core.runtime
  requireThat(store && runtime, 'denied')
  let active = true
  const ready = () =>
    active &&
    !state.isQuitting &&
    !draining() &&
    !isProgramBackground() &&
    state.store === store &&
    areHostBotsEnabled(store.getSettings()) &&
    state.core.runtime === runtime &&
    state.core.automations?.wakeGate.settled() === true
  const starts = new Map<string, number[]>()
  const pending = new Map<string, number>()
  function reserve(automationId: string, now: number) {
    for (const [id, times] of starts) {
      if (now - times.at(-1)! >= 60_000) {
        starts.delete(id)
      }
    }
    const recent = (starts.get(automationId) ?? []).filter((at) => now - at < 60_000)
    if (recent.length >= 8) {
      return false
    }
    starts.set(automationId, [...recent, now])
    return true
  }
  const deliver = async (input: BotEvent): Promise<Delivery> => {
    const a = await access(`id:${input.workspace}`)
    if (!a.current() || a.workspace !== input.workspace || !input.current()) {
      return 'unavailable'
    }
    const { binding, legacy } = sourceBindings(a, input)
    let digest: Promise<string | undefined> | undefined
    const recipients = store.listAutomations().flatMap((automation) => {
      const rule = canReceive(automation, binding, input, input.projectOnly ? undefined : legacy)
      return rule && automation.bot ? [{ automation, rule, botId: automation.bot.botId }] : []
    })
    const results = await Promise.allSettled(
      recipients.map(async ({ automation, rule, botId }) => {
        const count = pending.get(automation.id) ?? 0
        if (count >= 32) {
          return 'busy'
        }
        pending.set(automation.id, count + 1)
        try {
          const bot = store.getBots().find((b) => b.id === botId && eligible(b))
          if (!bot) {
            return 'bot-unavailable'
          }
          const permitted =
            input.kind === 'world' || input.kind === 'lens' ? await knowledge(a, bot) : a.current
          const current = () => {
            if (!ready() || !input.current() || !a.current() || !permitted()) {
              return false
            }
            const live = store.listAutomations().find((entry) => entry.id === automation.id)
            return (
              !!live?.enabled &&
              live.bot?.botId === botId &&
              live.on?.[0]?.id === rule.id &&
              store
                .getBots()
                .some((b) => b.id === botId && b.createdAt === bot.createdAt && eligible(b))
            )
          }
          if (!current()) {
            return 'revoked'
          }
          store.assertAutomationOwnerFence({
            id: automation.id,
            expectedOwner: { selector: { kind: 'self' } },
            operation: 'execute'
          })
          const event: AutomationRunEvent = {
            triggerId: rule.id,
            source: 'loupist',
            event: 'signal',
            key: input.kind === 'chart' ? input.id : key('bot-event', rule.id, input.id),
            occurredAt: input.at,
            text: [
              notice[input.kind],
              input.kind === 'watchlist' && rule.origin && input.rowId
                ? `Added watchlist entry id: ${input.rowId}`
                : undefined,
              input.kind === 'portfolio' || input.kind === 'lens' ? input.target : undefined,
              input.topic,
              input.detail
            ]
              .filter(Boolean)
              .join('\n')
          }
          const run = await runtime.runAutomationForEvent(automation.id, event, {
            current,
            reserve: async () => {
              const now = Date.now()
              if (!current()) {
                return { refused: true }
              }
              if (
                input.kind === 'chart' &&
                !canWakeFromSignal(store.listAutomationRuns(automation.id), now)
              ) {
                return {
                  refused: true,
                  reason:
                    'The previous chart signal is still running or was received less than five minutes ago.'
                }
              }
              if (input.kind === 'program') {
                digest ??= fingerprint(a, input.target).catch(() => undefined)
                if (!rule.digest || (await digest) !== rule.digest || !current()) {
                  return { refused: true, reason: 'The program changed or is unavailable.' }
                }
              }
              if (!reserve(automation.id, Date.now())) {
                return {
                  refused: true,
                  reason: 'This rule already received eight changes in the last minute.'
                }
              }
              return { event, runId: randomUUID() }
            },
            created: () => {}
          })
          if (
            run &&
            (run.status === 'dispatched' || run.status === 'completed' || run.dispatchedAt) &&
            rule.single &&
            current()
          ) {
            await runtime.updateAutomation(
              automation.id,
              { enabled: false },
              { expectedOwner: { selector: { kind: 'self' } } }
            )
          }
          return run ? 'recorded' : 'duplicate-or-revoked'
        } finally {
          const remaining = (pending.get(automation.id) ?? 1) - 1
          if (remaining) {
            pending.set(automation.id, remaining)
          } else {
            pending.delete(automation.id)
          }
        }
      })
    )
    let recorded = 0
    for (const [i, result] of results.entries()) {
      if (result.status === 'fulfilled' && result.value === 'recorded') {
        recorded++
        continue
      }
      const { automation, rule } = recipients[i]
      console.warn('[Loupist] Bot event not admitted', {
        automationId: automation.id,
        ruleId: rule.id,
        eventKey: key('bot-event', rule.id, input.id),
        reason: result.status === 'rejected' ? 'unavailable' : result.value
      })
    }
    return recorded ? 'recorded' : 'unavailable'
  }
  const unregister = registerBotEvents({
    interested: (workspace, kind, project) =>
      store.listAutomations().some((a) => {
        const rule = a.on?.find(isSignalTrigger)
        if (!a.enabled || !rule || (rule.single && signalClaimed(a))) {
          return false
        }
        const origin = rule.origin
        return (
          !origin ||
          (origin.kind === kind &&
            (origin.project !== undefined
              ? !project || origin.project === project
              : origin.workspace === workspace))
        )
      }),
    async deliver(input) {
      return admitOperation(() => deliver(input))
    }
  })
  return () => {
    active = false
    unregister()
  }
}
