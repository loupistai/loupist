import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { isScriptCommand, isScriptWrite } from './chart-actions'
import { savedSourceBinding } from './bot-source'
import { matchesSignalOrigin, savedDraftTask } from './bot-events'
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
import { directOwner, privateAudience, ownerPost, questionCurrent } from './private-audience'

export type MarketReader = {
  coordinator?: { session: string; workspace: string }
  direct?: boolean
  workspaceId?: string
  projectId?: string
  source?: Bot['investmentSource']
  current: () => boolean
  afterSelection?: (saved: Bot) => boolean
}

export type RoomAction =
  | 'source-lookup'
  | 'source-record'
  | 'source-update'
  | 'portfolio-draft'
  | 'lens-check'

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
    if (
      request.action === 'source-record' ||
      request.action === 'portfolio-draft' ||
      request.action === 'lens-check'
    ) {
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
  const cmd = request.command
  if (cmd.action === 'list') {
    return !cmd.recoverLegacy
  }
  if (
    [
      'read-selection',
      'study-list',
      'study-values',
      'study-catalog',
      'template-list',
      'compare'
    ].includes(cmd.action)
  ) {
    return true
  }
  if (isScriptCommand(cmd)) {
    return !isScriptWrite(cmd) || (direct && request.selector === 'id:@source')
  }
  return (
    direct &&
    request.selector === 'id:@source' &&
    ([
      'open',
      'load',
      'stream',
      'timeframe',
      'indicator',
      'study-add',
      'study-move',
      'study-remove',
      'draw',
      'draw-update'
    ].includes(cmd.action) ||
      (cmd.action === 'study-update' && cmd.signal === undefined))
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

export { savedDraftTask } from './bot-events'

export function privateSourceCurrent(
  runtime: RpcContext['runtime'],
  bot: Bot,
  session: string,
  runId?: string,
  binding?: Awaited<ReturnType<typeof savedSourceBinding>>,
  action?: string
) {
  const source = bot.investmentSource
  if (!privateAudience(runtime, bot, session)) {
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
  if (binding && !binding.current()) {
    return false
  }
  const projectId = bot.projectId ?? binding?.owner.id
  if (
    (action === 'portfolio-draft' || action === 'lens-check') &&
    !savedDraftTask(automation?.prompt, action)
  ) {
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
    const authorized = await workspaceSessionCheck(runtime, workspaceId, sessionId, caller)
    const current = () => liveLaunch() && authorized() && !lookup()
    requireThat(current(), 'Local owner access required')
    return { workspaceId, current, direct: authorized.direct }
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
  requireThat(liveLaunch() && privateAudience(runtime, bot, caller.sessionId), denied)
  const { turn, conversation } = await readBotTurn(
    runtime,
    runtime.getOrchestrationDb(),
    caller.sessionId
  )
  const runId = turn.automationRun ? turn.privateRunId : undefined
  const binding = runId && !bot.projectId ? await savedSourceBinding(runtime, bot) : undefined
  const session = caller.sessionId
  const question = turn.actingOnRequestId
  const group = isBotGroupMemberSession(session)
  const work = await getStructuredAgentSessionHost()?.currentWork(session)
  requireThat(!!question || !!runId || group || turn.typedByOwner, denied)
  requireThat(!turn.automationRun || (turn.singleMessage && !!runId), denied)
  const authorized = (selected = bot) =>
    liveLaunch() &&
    !!turn.turnItemId &&
    work?.activeTurn()?.item.itemId === turn.turnItemId &&
    privateSourceCurrent(
      runtime,
      selected,
      session,
      runId,
      binding,
      'action' in request ? request.action : undefined
    ) &&
    (question
      ? saved &&
        turn.singleMessage === true &&
        turn.requestIds.length === 1 &&
        !!questionCurrent(runtime, bot, session, question)
      : !group ||
        (turn.singleMessage === true &&
          ownerPost(runtime, bot, session, turn.rootOperation, runId)))
  requireThat(
    !conversation &&
      authorized() &&
      ownerMarketAccess(request, turn, true, source?.selectedAt, !!question),
    denied
  )
  return {
    bot,
    coordinator: (question && questionCurrent(runtime, bot, session, question)) || undefined,
    direct: directOwner(turn),
    projectId: bot.projectId,
    source: saved ? source : undefined,
    current: () => authorized(),
    afterSelection: 'action' in request && request.action === 'source-set' ? authorized : undefined
  }
}
