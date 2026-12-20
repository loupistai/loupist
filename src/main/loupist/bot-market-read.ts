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
import { runningAutomationRun } from '../runtime/rpc/methods/orchestration/messaging/bot-automation-place'
import { hasActiveSessionCallerCredential } from '../runtime/agent-session/environment/session-caller-tokens'
import { requireThat } from './contract'
import { privateInvestmentBot } from './investment-bot'

export type MarketReader = {
  projectId?: string
  source?: Bot['investmentSource']
  current: () => boolean
}

type Request =
  | ChartRequest
  | InvestmentRequest
  | InvestmentSourceRequest
  | { action: 'source-lookup'; selector: string }

export function ownerMarketAccess(request: Request, turn: BotActingTurn, home: boolean) {
  if (
    (turn.automationRun ? !turn.privateRunId : !home) ||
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
    if (request.action === 'add' || request.action === 'remove') {
      return direct && request.selector === 'id:@source'
    }
    return request.action === 'list' || request.action === 'source-lookup'
  }
  const cmd = request.command
  return (
    (direct &&
      request.selector === 'id:@source' &&
      (cmd.action === 'load' || cmd.action === 'stream')) ||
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

export async function marketReader(
  ctx: RpcContext,
  request: Request
): Promise<(MarketReader & { bot: Bot }) | undefined> {
  const { runtime } = ctx
  const caller = investmentCaller(ctx, 'Local owner access required')
  requireThat(
    ctx.caller?.kind === 'local-cli' &&
      (!ctx.callerScope || ctx.callerScope.kind === 'owner') &&
      !ctx.pairedDeviceId,
    'Local owner access required'
  )
  if (
    !caller ||
    ('selector' in request
      ? request.selector === caller.workspaceId || request.selector === `id:${caller.workspaceId}`
      : request.action === 'search')
  ) {
    return
  }

  const lookup = () =>
    botOfHomeWorkspace(runtime.requireStore().getBots?.() ?? [], caller.workspaceId)
  const bot = lookup()
  if (!bot) {
    return
  }
  const denied =
    'Use the private investment bot’s home chat to choose a source. Use the selected workspace for direct changes. Automated runs can read it.'
  const saved = 'selector' in request && request.selector === 'id:@source'
  const source = bot.investmentSource
  if (saved) {
    requireThat(source, 'Choose a project and workspace in the bot’s private chat first.')
  }
  const launch = caller.verifiedLaunch
  requireThat(launch, denied)
  const current = () => {
    const live = lookup()
    return (
      !ctx.signal?.aborted &&
      hasActiveSessionCallerCredential(caller.sessionId, launch.spawnToken) &&
      runtime.bots.enabled() &&
      live?.id === bot.id &&
      live.createdAt === bot.createdAt &&
      live.projectId === bot.projectId &&
      live.investmentSource?.fingerprint === source?.fingerprint &&
      live.investmentSource?.selectedAt === source?.selectedAt &&
      live.chatSessionId === bot.chatSessionId &&
      privateInvestmentBot(live)
    )
  }
  requireThat(current() && !isBotGroupMemberSession(caller.sessionId), denied)
  const { turn, conversation } = await readBotTurn(
    runtime,
    runtime.getOrchestrationDb(),
    caller.sessionId
  )
  requireThat(
    !conversation &&
      ownerMarketAccess(request, turn, bot.chatSessionId === caller.sessionId) &&
      current(),
    denied
  )
  if (turn.automationRun) {
    const run = runningAutomationRun(runtime, caller.sessionId)
    const automation =
      run &&
      runtime
        .requireStore()
        .listAutomations?.()
        .find((a) => a.id === run.automationId)
    const target = automation?.bot
    requireThat(
      run?.id === turn.privateRunId &&
        (!saved || (source && run && run.createdAt >= source.selectedAt)) &&
        target?.botId === bot.id &&
        (target.resultsTo === 'chat' || target.resultsTo === 'none'),
      denied
    )
  }
  return { bot, projectId: bot.projectId, source: saved ? source : undefined, current }
}
