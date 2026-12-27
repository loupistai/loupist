import { linkedChartAccess } from './chart-actions'
import { savedSourceBinding } from './bot-source'
import { matchesSignalOrigin, admittedDraftTask } from './bot-events'
import { isSignalTrigger } from '../../shared/automation-signals'
import type { Bot } from '../../shared/bot-types'
import type { ChartRequest } from '../../shared/rpc-contract/chart-params'
import type {
  InvestmentRequest,
  InvestmentSourceRequest
} from '../../shared/rpc-contract/investment-params'
import { turnActsForOwner, type BotActingTurn } from '../bots/access/bot-request-asker'
import type { RpcContext } from '../runtime/rpc/core'
import {
  automationPlace,
  runningAutomationRun
} from '../runtime/rpc/methods/orchestration/messaging/bot-automation-place'
import { requireThat } from './contract'
import { directOwner, privateAudience } from '../runtime/rpc/callers/local-owner-audience'
import { resolveLocalOwnerCaller } from '../runtime/rpc/callers/local-owner-caller'

export type MarketReader = {
  coordinator?: { session: string; workspace: string }
  direct?: boolean
  workspaceId?: string
  projectId?: string
  botChat?: { workspace: string; session: string; botId: string }
  source?: Bot['investmentSource']
  current: () => boolean
  afterSelection?: (saved: Bot) => boolean
}

export type RoomAction = 'source-lookup' | 'source-record' | 'source-update' | 'portfolio-draft'

type Request =
  | ChartRequest
  | InvestmentRequest
  | InvestmentSourceRequest
  | { action: RoomAction; selector: string }

export function ownerMarketAccess(
  request: Request,
  turn: BotActingTurn,
  privateSession: boolean,
  selectedAt?: number,
  consultation = false
) {
  if (
    (turn.automationRun
      ? !turn.privateRunId ||
        (!('action' in request && request.action === 'search') &&
          (!('selector' in request) || request.selector !== 'id:@source'))
      : !privateSession ||
        (selectedAt !== undefined && (turn.rootObservedAt ?? -1) < selectedAt)) ||
    turn.wokenAt ||
    (turn.actingOnRequestId && !consultation) ||
    (!turn.automationRun && !consultation && !directOwner(turn)) ||
    turn.originPlace ||
    turn.readBack ||
    !turnActsForOwner(turn)
  ) {
    return false
  }
  const direct = privateSession && !consultation && directOwner(turn)
  if (!('command' in request)) {
    if (
      request.action === 'source-set' ||
      request.action === 'source-clear' ||
      request.action === 'source-list'
    ) {
      return direct
    }
    if (request.action === 'source-record' || request.action === 'portfolio-draft') {
      return (direct || !!turn.automationRun) && request.selector === 'id:@source'
    }
    if (
      request.action === 'add' ||
      request.action === 'remove' ||
      request.action === 'source-update'
    ) {
      return direct && request.selector === 'id:@source'
    }
    return (
      request.action === 'search' || request.action === 'list' || request.action === 'source-lookup'
    )
  }
  return linkedChartAccess(request, direct)
}

export function privateSourceCurrent(
  runtime: RpcContext['runtime'],
  bot: Bot,
  session: string,
  runId?: string,
  binding?: { current(): boolean; owner: { id: string } },
  action?: string
) {
  return (
    privateAudience(runtime, bot, session) &&
    automationCurrent(runtime, bot, session, runId, binding, action)
  )
}
function automationCurrent(
  runtime: RpcContext['runtime'],
  bot: Bot,
  session: string,
  runId?: string,
  binding?: { current(): boolean; owner: { id: string } },
  action?: string
) {
  const source = bot.investmentSource
  if (!runId) {
    return true
  }
  const run = runningAutomationRun(runtime, session)
  const automation =
    run &&
    runtime
      .requireStore()
      .listAutomations?.()
      .find((a) => a.id === run.automationId)
  const target = automation?.bot
  const trigger = automation?.on?.[0]
  if (
    run?.event?.source === 'loupist' &&
    (!trigger || !isSignalTrigger(trigger) || trigger.id !== run.event.triggerId)
  ) {
    return false
  }
  if (binding && !binding.current()) {
    return false
  }
  const projectId = bot.projectId ?? binding?.owner.id
  if (action === 'portfolio-draft' && !admittedDraftTask(automation, run)) {
    return false
  }
  if (
    trigger &&
    isSignalTrigger(trigger) &&
    !matchesSignalOrigin({ investmentSource: source, projectId }, trigger.origin)
  ) {
    return false
  }
  return !!(
    source &&
    run &&
    run.id === runId &&
    (!run.event || run.event.source === 'loupist') &&
    !target?.home &&
    !target?.chat?.toConversation &&
    run.createdAt >= source.selectedAt &&
    !automationPlace(runtime, session, undefined, null) &&
    target?.botId === bot.id &&
    (target.resultsTo === 'chat' || target.resultsTo === 'none')
  )
}

export async function canEditBotAutomation(ctx: RpcContext, botId: string) {
  return (await botAutomationEditGuard(ctx, botId))()
}

export async function botAutomationEditGuard(ctx: RpcContext, botId: string) {
  const reader = await marketReader(ctx, { action: 'source-list' })
  if (!reader) {
    return () => !ctx.signal?.aborted
  }
  if (!reader.direct || !reader.current()) {
    return () => false
  }
  if ('bot' in reader) {
    return () => reader.bot.id === botId && reader.current()
  }
  const bot = ctx.runtime
    .requireStore()
    .getBots?.()
    .find((item) => item.id === botId)
  if (!bot || bot.investmentSource?.workspace !== reader.workspaceId) {
    return () => false
  }
  const binding = await savedSourceBinding(ctx.runtime, bot)
  return () =>
    !!binding && binding.workspace === reader.workspaceId && binding.current() && reader.current()
}

export async function marketReader(
  ctx: RpcContext,
  request: Request,
  admitted?: () => boolean
): Promise<(MarketReader & ({ bot: Bot } | { workspaceId: string })) | undefined> {
  const saved = 'selector' in request && request.selector === 'id:@source'
  const owner = await resolveLocalOwnerCaller(ctx, savedSourceBinding, { linked: saved, admitted })
  if (!owner) {
    return
  }
  if (owner.kind === 'workspace') {
    if ('action' in request && request.action === 'source-lookup') {
      return
    }
    return owner
  }
  const denied = 'This action needs a private local bot and access to its linked project.'
  const { bot, turn, session, runId, binding, coordinator, direct } = owner
  const source = bot.investmentSource
  if (saved) {
    requireThat(source, 'Link a project in the bot sidebar first.')
  }
  if ('selector' in request && !saved) {
    requireThat(bot.projectId, denied)
  }
  const authorized = (selected = bot) =>
    owner.current(selected) &&
    automationCurrent(
      ctx.runtime,
      selected,
      session,
      runId,
      binding,
      'action' in request ? request.action : undefined
    )
  requireThat(
    authorized() &&
      ownerMarketAccess(request, turn, true, source?.selectedAt, !!turn.actingOnRequestId),
    denied
  )
  return {
    bot,
    coordinator,
    direct,
    projectId: bot.projectId,
    botChat: saved && direct ? { workspace: owner.workspaceId, session, botId: bot.id } : undefined,
    source: saved ? source : undefined,
    current: () => authorized(),
    afterSelection: 'action' in request && request.action === 'source-set' ? authorized : undefined
  }
}
