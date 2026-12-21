import { signalClaimed } from '../../shared/automation-signals'
import { areHostBotsEnabled } from '../bots/bot-team-policy'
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
  let starts: number[] = []
  let pending = 0
  const deliver = async (input: BotEvent): Promise<Delivery> => {
    const a = await access(`id:${input.workspace}`)
    if (!a.current() || a.workspace !== input.workspace || !input.current()) {
      return 'unavailable'
    }
    const { binding, legacy } = sourceBindings(a, input)
    // Count an incoming change once, even when several independent automation lanes accept it.
    let admitted: boolean | undefined
    let digest: Promise<string | undefined> | undefined
    const reserveChange = (now: number) => {
      if (admitted === undefined) {
        starts = starts.filter((at) => now - at < 60_000)
        admitted = starts.length < 8
        if (admitted) {
          starts.push(now)
        }
      }
      return admitted
    }
    const results = await Promise.allSettled(
      store.listAutomations().map(async (automation) => {
        const rule = canReceive(automation, binding, input, input.projectOnly ? undefined : legacy)
        if (!rule || !automation.bot) {
          return false
        }
        const botId = automation.bot.botId
        const bot = store.getBots().find((b) => b.id === botId && eligible(b))
        if (!bot) {
          return false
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
          return false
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
                return { refused: true }
              }
            }
            if (!reserveChange(Date.now())) {
              return {
                refused: true,
                reason: 'Eight changes have already triggered bots in the last minute.'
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
        return !!run
      })
    )
    if (results.some((result) => result.status === 'rejected')) {
      console.warn('[Loupist] Could not deliver a bot event to every recipient.')
    }
    if (admitted === false) {
      return 'limited'
    }
    return results.some((result) => result.status === 'fulfilled' && result.value)
      ? 'recorded'
      : 'unavailable'
  }
  const unregister = registerBotEvents({
    interested: (workspace, kind, project) =>
      ready() &&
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
      if (!ready() || !input.current() || pending >= 32) {
        return 'unavailable'
      }
      pending++
      try {
        return await admitOperation(() => deliver(input))
      } finally {
        pending--
      }
    }
  })
  return () => {
    active = false
    unregister()
  }
}
