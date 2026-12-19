import { areHostBotsEnabled } from '../bots/bot-team-policy'
import { canWakeFromSignal } from '../../shared/automations/workspace-signal'
import { randomUUID } from 'node:crypto'
import type { AutomationRunEvent } from '../../shared/automation-event-triggers'
import { isSignalTrigger } from '../../shared/automation-event-triggers'
import type { Bot } from '../../shared/bot-types'
import type { mainProcessState } from '../startup/main-process-state'
import { key, requireThat } from './contract'
import { canReceive, registerBotEvents, sourceBinding, type BotEvent } from './bot-events'
import { chartScope } from './investment-storage'
import { admitWork, draining } from './updates/drain'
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

export function createBotDelivery(
  state: typeof mainProcessState,
  access: (selector: string) => Promise<Access>,
  knowledge: (a: Access, bot: Bot) => Promise<() => boolean>,
  eligible: (bot: Bot) => boolean,
  fingerprint: (a: Access, target: string) => Promise<string | undefined>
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
  let inspections: { binding: string; at: number }[] = []
  let pending = 0
  const deliver = async (input: BotEvent) => {
    const a = await access(`id:${input.workspace}`)
    if (!a.current() || a.workspace !== input.workspace || !input.current()) {
      return false
    }
    const scope = chartScope(a.project, a.workspace, a.instance, a.cwd)
    const binding = sourceBinding(scope, input)
    let accepted = false
    for (const automation of store.listAutomations()) {
      const rule = canReceive(automation, binding, input)
      if (!rule || !automation.bot) {
        continue
      }
      const botId = automation.bot.botId
      const bot = store.getBots().find((b) => b.id === botId && eligible(b))
      if (!bot) {
        continue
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
        continue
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
          starts = starts.filter((at) => now - at < 60000)
          if (
            !current() ||
            starts.length >= 8 ||
            (input.kind === 'chart' &&
              !canWakeFromSignal(store.listAutomationRuns(automation.id), now))
          ) {
            return { refused: true }
          }
          if (input.kind === 'program') {
            inspections = inspections.filter((entry) => now - entry.at < 60000)
            if (inspections.filter((entry) => entry.binding === binding).length >= 8) {
              return { refused: true }
            }
            inspections.push({ binding, at: now })
            const digest = await fingerprint(a, input.target).catch(() => undefined)
            if (!digest || digest !== rule.digest || !current() || starts.length >= 8) {
              return { refused: true }
            }
          }
          starts.push(Date.now())
          return { event, runId: randomUUID() }
        },
        created: () => {}
      })
      if (run) {
        accepted = true
        if (rule.single && current()) {
          await runtime.updateAutomation(
            automation.id,
            { enabled: false },
            { expectedOwner: { selector: { kind: 'self' } } }
          )
        }
      }
    }
    return accepted
  }
  const unregister = registerBotEvents({
    interested: () =>
      ready() && store.listAutomations().some((a) => a.enabled && a.on?.some(isSignalTrigger)),
    async deliver(input) {
      if (!ready() || !input.current() || pending >= 32) {
        return false
      }
      pending++
      try {
        return await admitWork(() => deliver(input))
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
