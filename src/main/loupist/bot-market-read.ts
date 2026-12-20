import { matchesSignalOrigin } from './bot-events'
import { isSignalTrigger } from '../../shared/automation-signals'
import { workspaceSessionCheck } from './workspace-session-check'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import { botOfHomeWorkspace } from '../../shared/bots/bot-homes'
import type { Bot } from '../../shared/bot-types'
import type { ChartRequest } from '../../shared/rpc-contract/chart-params'
import type {
  InvestmentRequest,
  InvestmentSourceRequest
} from '../../shared/rpc-contract/investment-params'
import { turnActsForOwner, type BotActingTurn } from '../bots/bot-request-asker'
import { getActiveRpcAgentSessionId } from '../runtime/rpc/callers/active-call'
import type { RpcContext } from '../runtime/rpc/core'
import { readBotTurn } from '../runtime/rpc/methods/orchestration/messaging/bot-turn-read'
import {
  automationPlace,
  runningAutomationRun
} from '../runtime/rpc/methods/orchestration/messaging/bot-automation-place'
import { hasActiveSessionCallerCredential } from '../runtime/agent-session/environment/session-caller-tokens'
import { requireThat } from './contract'
import { privateInvestmentBot } from '../../shared/loupist/private-bot'

export type MarketReader = {
  workspaceId?: string
  projectId?: string
  source?: Bot['investmentSource']
  current: () => boolean
}

export type RoomAction = 'source-lookup' | 'source-record' | 'source-update'

type Request =
  | ChartRequest
  | InvestmentRequest
  | InvestmentSourceRequest
  | { action: RoomAction; selector: string }

export function ownerMarketAccess(
  request: Request,
  turn: BotActingTurn,
  home: boolean,
  selectedAt?: number
) {
  if (
    (turn.automationRun
      ? !turn.privateRunId || !('selector' in request) || request.selector !== 'id:@source'
      : !home || (selectedAt !== undefined && (turn.rootObservedAt ?? -1) < selectedAt)) ||
    turn.wokenAt ||
    turn.actingOnRequestId ||
    !turnActsForOwner(turn)
  ) {
    return false
  }
  const direct = home && !turn.automationRun && !!turn.typedByPerson
  if (!('command' in request)) {
    if (
      request.action === 'source-set' ||
      request.action === 'source-clear' ||
      request.action === 'source-list'
    ) {
      return direct
    }
    if (request.action === 'search') {
      return true
    }
    if (request.action === 'source-record') {
      return (direct || !!turn.automationRun) && request.selector === 'id:@source'
    }
    if (
      request.action === 'add' ||
      request.action === 'remove' ||
      request.action === 'source-update'
    ) {
      return direct && request.selector === 'id:@source'
    }
    return request.action === 'list' || request.action === 'source-lookup'
  }
  const cmd = request.command
  return (
    (direct &&
      request.selector === 'id:@source' &&
      (cmd.action === 'open' || cmd.action === 'load' || cmd.action === 'stream')) ||
    (cmd.action === 'list' && !cmd.recoverLegacy) ||
    cmd.action === 'read-selection' ||
    cmd.action === 'study-list' ||
    cmd.action === 'study-values'
  )
}

export function investmentCaller(ctx: RpcContext, denial = 'denied') {
  const caller = ctx.orchestrationCaller
  const claimed =
    getActiveRpcAgentSessionId() ||
    ctx.orchestrationCompatibilityEvidence?.structuredSession ||
    ctx.orchestrationCompatibilityEvidence?.sessionCallerToken
  requireThat(
    !ctx.plugin &&
      !ctx.signal?.aborted &&
      caller?.kind !== 'peer' &&
      (!claimed || caller?.sessionId) &&
      (!caller || caller.verifiedLaunch),
    denial
  )
  return caller
}

export function privateSourceCurrent(
  runtime: RpcContext['runtime'],
  bot: Bot,
  session: string,
  runId?: string
) {
  const live = runtime
    .requireStore()
    .getBots?.()
    .find((entry) => entry.id === bot.id)
  const source = bot.investmentSource
  if (
    !runtime.bots.enabled() ||
    !live ||
    live.createdAt !== bot.createdAt ||
    live.projectId !== bot.projectId ||
    live.chatSessionId !== bot.chatSessionId ||
    live.folderWorkspaceId !== bot.folderWorkspaceId ||
    live.investmentSource?.fingerprint !== source?.fingerprint ||
    live.investmentSource?.selectedAt !== source?.selectedAt ||
    !privateInvestmentBot(live) ||
    isBotGroupMemberSession(session)
  ) {
    return false
  }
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
  if (trigger && isSignalTrigger(trigger) && !matchesSignalOrigin(bot, trigger.origin)) {
    return false
  }
  return !!(
    source &&
    run &&
    run.id === runId &&
    run.createdAt >= source.selectedAt &&
    !automationPlace(runtime, session, undefined, null) &&
    target?.botId === bot.id &&
    (target.resultsTo === 'chat' || target.resultsTo === 'none')
  )
}

export async function marketReader(
  ctx: RpcContext,
  request: Request
): Promise<(MarketReader & ({ bot: Bot } | { workspaceId: string })) | undefined> {
  const { runtime } = ctx
  const caller = investmentCaller(ctx, 'Local owner access required')
  requireThat(
    ctx.caller?.kind === 'local-cli' &&
      (!ctx.callerScope || ctx.callerScope.kind === 'owner') &&
      !ctx.pairedDeviceId,
    'Local owner access required'
  )
  if (!caller) {
    return
  }
  const launch = caller.verifiedLaunch
  requireThat(launch, 'Local owner access required')
  const liveLaunch = () =>
    !ctx.signal?.aborted && hasActiveSessionCallerCredential(caller.sessionId, launch.spawnToken)
  const lookup = () =>
    botOfHomeWorkspace(runtime.requireStore().getBots?.() ?? [], caller.workspaceId)
  const bot = lookup()
  if (!bot) {
    if ('action' in request && request.action === 'source-lookup') {
      return
    }
    const { workspaceId, sessionId } = caller
    const authorized = workspaceSessionCheck(runtime, workspaceId, sessionId, caller)
    const current = () => liveLaunch() && authorized() && !lookup()
    requireThat(current(), 'Local owner access required')
    return { workspaceId, current }
  }
  const denied = 'This action needs a private investment bot and access to its linked project.'
  const saved = 'selector' in request && request.selector === 'id:@source'
  const source = bot.investmentSource
  if (saved) {
    requireThat(source, 'Link a project in the bot sidebar first.')
  }
  if ('selector' in request && !saved) {
    requireThat(bot.projectId, denied)
  }
  const current = () => liveLaunch() && privateSourceCurrent(runtime, bot, caller.sessionId)
  requireThat(current(), denied)
  const { turn, conversation } = await readBotTurn(
    runtime,
    runtime.getOrchestrationDb(),
    caller.sessionId
  )
  const runId = turn.automationRun ? turn.privateRunId : undefined
  const authorized = runId
    ? () => liveLaunch() && privateSourceCurrent(runtime, bot, caller.sessionId, runId)
    : current
  requireThat(
    !conversation &&
      ownerMarketAccess(
        request,
        turn,
        bot.chatSessionId === caller.sessionId,
        saved ? source?.selectedAt : undefined
      ) &&
      authorized(),
    denied
  )
  return { bot, projectId: bot.projectId, source: saved ? source : undefined, current: authorized }
}
