import type { Bot } from '../../shared/bot-types'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import { botOfHomeWorkspace } from '../../shared/bots/bot-homes'
import type { ChartRequest } from '../../shared/rpc-contract/chart-params'
import type { InvestmentRequest } from '../../shared/rpc-contract/investment-params'
import { turnActsForOwner, type BotActingTurn } from '../bots/bot-request-asker'
import { getActiveRpcAgentSessionId } from '../runtime/rpc/callers/active-call'
import type { RpcContext } from '../runtime/rpc/core'
import { readBotTurn } from '../runtime/rpc/methods/orchestration/messaging/bot-turn-read'
import { runningAutomationRun } from '../runtime/rpc/methods/orchestration/messaging/bot-automation-place'
import { hasActiveSessionCallerCredential } from '../runtime/agent-session/environment/session-caller-tokens'
import { requireThat } from './contract'
import { privateInvestmentBot } from '../../shared/bots/private-investment-bot'

export type MarketReader = Pick<Bot, 'projectId' | 'researchWorkspace'> & { current: () => boolean }

export function ownerMarketRead(
  request: ChartRequest | InvestmentRequest,
  turn: BotActingTurn,
  home: boolean
) {
  if (
    (turn.automationRun ? !turn.privateRunId : !home) ||
    turn.wokenAt ||
    turn.actingOnRequestId ||
    !turnActsForOwner(turn)
  ) {
    return false
  }
  if (!('command' in request)) {
    return request.action === 'list'
  }
  const cmd = request.command
  return (
    (cmd.action === 'list' && !cmd.recoverLegacy) ||
    cmd.action === 'read-selection' ||
    cmd.action === 'study-list' ||
    cmd.action === 'study-values'
  )
}

export async function marketReader(
  ctx: RpcContext,
  request: ChartRequest | InvestmentRequest
): Promise<MarketReader | undefined> {
  const { orchestrationCaller: caller, runtime } = ctx
  const claimed =
    getActiveRpcAgentSessionId() ||
    ctx.orchestrationCompatibilityEvidence?.structuredSession ||
    ctx.orchestrationCompatibilityEvidence?.sessionCallerToken
  requireThat(
    !ctx.plugin &&
      ctx.caller?.kind === 'local-cli' &&
      (!ctx.callerScope || ctx.callerScope.kind === 'owner') &&
      !ctx.pairedDeviceId &&
      caller?.kind !== 'peer' &&
      (!claimed || caller) &&
      (!caller || caller.verifiedLaunch),
    'Local owner access required'
  )
  if (
    !caller ||
    !('selector' in request) ||
    request.selector === caller.workspaceId ||
    request.selector === `id:${caller.workspaceId}`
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
    'Only a private investment bot working for its owner can read another workspace’s Watchlist or Charts. Changes stay in the bot’s own workspace.'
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
      live.researchWorkspace?.id === bot.researchWorkspace?.id &&
      live.researchWorkspace?.instance === bot.researchWorkspace?.instance &&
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
      ownerMarketRead(request, turn, bot.chatSessionId === caller.sessionId) &&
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
        target?.botId === bot.id &&
        (target.resultsTo === 'chat' || target.resultsTo === 'none'),
      denied
    )
  }
  return { projectId: bot.projectId, researchWorkspace: bot.researchWorkspace, current }
}
