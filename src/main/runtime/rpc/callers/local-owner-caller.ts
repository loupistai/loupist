import { botOfHomeWorkspace } from '../../../../shared/bots/bot-homes'
import { isBotGroupMemberSession } from '../../../../shared/bots/bot-group'
import { agentSessionOwnerObservationIsLive } from '../../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { hasActiveSessionCallerCredential } from '../../agent-session/environment/session-caller-tokens'
import type { RpcContext } from '../core'
import { readBotTurn } from '../methods/orchestration/messaging/bot-turn-read'
import { getActiveRpcAgentSessionId } from './active-call'
import { workspaceSessionCheck, type ResolveSource } from './local-owner-session'
import {
  privateAudience,
  roomOwnerTurn,
  directOwner,
  ownerPost,
  questionCurrent
} from './local-owner-audience'

function check(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message)
  }
}

export function isStandaloneOwnerSend(ctx: RpcContext): boolean {
  return (
    !!ctx.authenticatedCallerFingerprint &&
    !ctx.orchestrationCaller &&
    !ctx.structuredAgentCliSourceEvidence &&
    !getActiveRpcAgentSessionId() &&
    !ctx.orchestrationCompatibilityEvidence &&
    validLocalOwner(ctx)
  )
}

function validLocalOwner(ctx: RpcContext) {
  return (
    !ctx.plugin &&
    !ctx.signal?.aborted &&
    ctx.caller?.kind === 'local-cli' &&
    (!ctx.callerScope || ctx.callerScope.kind === 'owner') &&
    ctx.pairedDeviceId === undefined
  )
}

export function localOwnerIdentity(ctx: RpcContext, denial = 'denied') {
  const caller = ctx.orchestrationCaller
  const claims =
    ctx.structuredAgentCliSourceEvidence ||
    getActiveRpcAgentSessionId() ||
    ctx.orchestrationCompatibilityEvidence?.structuredSession ||
    ctx.orchestrationCompatibilityEvidence?.sessionCallerToken
  check(
    validLocalOwner(ctx) &&
      caller?.kind !== 'peer' &&
      (!claims || caller?.sessionId) &&
      (!caller || caller.verifiedLaunch),
    denial
  )
  return caller
}

// A workspace operation binds the session's own launch. A linked read also binds its recipient.
export async function resolveLocalOwnerCaller(
  ctx: RpcContext,
  resolveSource: ResolveSource,
  options: {
    workspace?: string
    admitted?: () => boolean
    linked?: boolean
  }
) {
  const { runtime } = ctx
  const denial = options.workspace ? 'denied' : 'Local owner access required'
  const caller = localOwnerIdentity(ctx, denial)
  if (!caller) {
    return
  }
  const { sessionId: session, workspaceId, verifiedLaunch: launch } = caller
  check(launch && (!options.workspace || options.workspace === workspaceId), denial)
  const host = getStructuredAgentSessionHost()
  const record = host?.deps.store.getConversation(session)
  const live = () => {
    if (ctx.signal?.aborted || !hasActiveSessionCallerCredential(session, launch.spawnToken)) {
      return false
    }
    const row = host?.deps.store.getConversation(session)
    return !!(
      record &&
      row &&
      host === getStructuredAgentSessionHost() &&
      row.createdAt === record.createdAt &&
      row.currentFence === record.currentFence &&
      row.currentFence === launch.fence &&
      agentSessionOwnerObservationIsLive(row.ownerObservation) &&
      row.ownerObservation.ownerProcess?.spawnToken === launch.spawnToken &&
      row.location.workspaceId === workspaceId &&
      row.location.executionHostId === LOCAL_EXECUTION_HOST_ID
    )
  }
  const home = () => botOfHomeWorkspace(runtime.requireStore().getBots?.() ?? [], workspaceId)
  const bot = !options.workspace && home()
  if (!bot) {
    const authorized = await workspaceSessionCheck(
      runtime,
      workspaceId,
      session,
      resolveSource,
      caller
    )
    const current = () =>
      live() && authorized(options.admitted?.()) && (!!options.workspace || !home())
    check(current(), denial)
    return {
      kind: 'workspace' as const,
      session,
      workspaceId,
      current,
      direct: authorized.direct,
      coordinator: authorized.coordinator
    }
  }
  const denied = 'This action needs a private local bot and access to its linked project.'
  check(live() && privateAudience(runtime, bot, session), denied)
  const db = runtime.getOrchestrationDb()
  const { turn: recorded, conversation } = await readBotTurn(runtime, db, session)
  const turn = roomOwnerTurn(runtime, bot, session, recorded)
  const runId = turn.automationRun ? turn.privateRunId : undefined
  const binding = runId && !bot.projectId ? await resolveSource(runtime, bot) : undefined
  const question = turn.actingOnRequestId
  const group = isBotGroupMemberSession(session)
  const work = await host?.currentWork(session)
  check(
    !conversation &&
      (question ||
        runId ||
        group ||
        turn.typedByOwner ||
        (options.linked && turn.localOwnerSend && directOwner(turn))) &&
      (!turn.automationRun || (turn.singleMessage && runId)),
    denied
  )
  const recipient = () => question && questionCurrent(runtime, bot, session, question)
  const current = (selected = bot) =>
    !!(
      live() &&
      host === getStructuredAgentSessionHost() &&
      runtime.getOrchestrationDb() === db &&
      turn.turnItemId &&
      (options.admitted?.() || work?.activeTurn()?.item.itemId === turn.turnItemId) &&
      privateAudience(runtime, selected, session) &&
      (question
        ? options.linked && turn.singleMessage && turn.requestIds.length === 1 && recipient()
        : !group ||
          (turn.singleMessage && ownerPost(runtime, bot, session, turn.rootOperation, runId)))
    )
  check(current(), denied)
  return {
    kind: 'bot' as const,
    workspaceId,
    session,
    bot,
    turn,
    binding,
    runId,
    coordinator: recipient() || undefined,
    current,
    direct: directOwner(turn)
  }
}
