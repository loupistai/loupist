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
  let pending = 0
  const deliver = async (input: BotEvent) => {
    const a = await access(`id:${input.workspace}`)
    if (!a.current() || a.workspace !== input.workspace || !input.current()) {
      return false
    }
    const scope = chartScope(a.project, a.workspace, a.instance, a.cwd)
    const projectWide = input.kind === 'watchlist'
    const binding = sourceBinding(projectWide ? a.project : scope, input)
    const legacy = projectWide && !input.projectOnly ? sourceBinding(scope, input) : undefined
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
        const rule = canReceive(automation, binding, input, legacy)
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
            if (!reserveChange(now)) {
              return {
                refused: true,
                reason: 'Eight changes have already triggered bots in the last minute.'
              }
            }
            if (input.kind === 'program') {
              digest ??= fingerprint(a, input.target).catch(() => undefined)
              if (!rule.digest || (await digest) !== rule.digest || !current()) {
                return { refused: true }
              }
            }
            return { event, runId: randomUUID() }
          },
          created: () => {}
        })
        if (run && rule.single && current()) {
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
    return results.some((result) => result.status === 'fulfilled' && result.value)
  }
  const unregister = registerBotEvents({
    interested: (workspace, kind, project) =>
      ready() &&
      store.listAutomations().some((a) => {
        const rule = a.on?.find(isSignalTrigger)
        if (!a.enabled || !rule || (rule.single && a.requestReceipts?.length)) {
          return false
        }
        const origin = rule.origin
        return (
          !origin ||
          (origin.kind === kind &&
            (kind === 'watchlist'
              ? !project || origin.project === project
              : origin.workspace === workspace))
        )
      }),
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
