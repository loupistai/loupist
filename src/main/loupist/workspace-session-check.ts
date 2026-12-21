import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { dispatchCompletionEpoch } from '../runtime/orchestration/db/dispatch-context/dispatch-completion-epoch'
import { savedSourceBinding } from './bot-source'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { readBotTurn } from '../runtime/rpc/methods/orchestration/messaging/bot-turn-read'
import type { BotActingTurn } from '../bots/bot-request-asker'
import type { DispatchContextRow } from '../runtime/orchestration/db/orchestration-records'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { actsForOwner } from '../../shared/bots/bot-acts-for'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import type { OrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { privateAudience, ownerPost, directOwner } from './private-audience'
import { runtimeBotGroups } from '../bots/bot-group-runtime'
import { botOfSession } from '../bots/bot-session-tabs'
import { privateBot } from '../../shared/loupist/private-bot'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { isPeerCoordinatorAddress } from '../runtime/orchestration/addressing/orchestration-caller-identity'
import { resolveOrcaSessionParty } from '../runtime/orchestration/addressing/orchestration-party'
import { currentRunCoordinatorOrcaSessionId } from '../runtime/orchestration/db/runs/run-coordinator-orca-session'
import { runStarter } from '../bots/team-share/chat-tab-person'
import { chatPaneKey } from '../../shared/agent-session/view/structured-agent-session-projection'
import {
  isRecordedStructuredWorkerSession,
  resolveStructuredWorkerAuthority,
  resolveStructuredWorkerIdentity,
  holdStructuredWorker
} from '../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-authority'

function actsOnlyForOwner(stamp: string | null) {
  if (stamp === null) {
    return true
  }
  try {
    const askers: unknown = JSON.parse(stamp)
    return Array.isArray(askers) && actsForOwner(askers)
  } catch {
    return false
  }
}

export function freshOwnerFollowup(
  dispatch: Pick<DispatchContextRow, 'status' | 'completed_at' | 'capability_revoked_at'>,
  turn: BotActingTurn,
  activeTurn?: string
) {
  return (
    dispatch.status === 'completed' &&
    !!dispatch.completed_at &&
    dispatch.capability_revoked_at === dispatch.completed_at &&
    !!activeTurn &&
    activeTurn === turn.turnItemId &&
    !!turn.rootItemId &&
    (turn.rootObservedAt ?? -1) > (dispatchCompletionEpoch(dispatch.completed_at) ?? Infinity) &&
    !!turn.typedByOwner &&
    directOwner(turn)
  )
}

export async function workspaceSessionCheck(
  runtime: OrcaRuntimeService,
  workspace: string,
  session: OrcaSessionId,
  party = resolveOrcaSessionParty(session, runtime.getOrchestrationDb())
) {
  const db = runtime.getOrchestrationDb()
  const { terminalHandle: handle, paneKey, orcaSessionId } = party
  const initial = handle && paneKey ? db.getActiveDispatchForIdentity(handle, paneKey) : undefined
  const settled =
    !initial && handle && paneKey ? db.getLatestDispatchForTerminal(handle, paneKey) : undefined
  const host = getStructuredAgentSessionHost()
  const interactive =
    host && (!handle || settled?.status === 'completed')
      ? await readBotTurn(runtime, db, session).catch(() => undefined)
      : undefined
  const work = interactive && (await host?.currentWork(session))
  const liveOwner = () =>
    !!interactive &&
    !interactive.conversation &&
    !!interactive.turn.turnItemId &&
    interactive.turn.turnItemId === work?.activeTurn()?.item.itemId &&
    !!interactive.turn.typedByOwner &&
    directOwner(interactive.turn)
  const run = initial && db.getRun(initial.run_id)
  const coordinator = run && currentRunCoordinatorOrcaSessionId(run)
  const principal = coordinator && botOfSession(runtime.bots, coordinator)
  const source = principal && principal.investmentSource
  const started = initial?.dispatched_at?.startsWith(`${initial.created_at}.`)
    ? initial.dispatched_at
    : initial?.created_at
  const binding =
    source &&
    initial &&
    source.workspace === workspace &&
    (dispatchCompletionEpoch(started) ?? -1) >= source.selectedAt
      ? await savedSourceBinding(runtime, principal).catch(() => undefined)
      : undefined
  const liveAtStart = liveOwner()
  const current = (admitted = false) => {
    if (
      runtime.getOrchestrationDb() !== db ||
      runtime.chatTabPersonOf(session) !== 'owner' ||
      runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(session)) ||
      (!admitted && liveAtStart && !liveOwner()) ||
      runtime.teammateChatTabSessionIds().has(session)
    ) {
      return false
    }
    if (!handle) {
      return !isRecordedStructuredWorkerSession(orcaSessionId, db)
    }
    // Outside a bot home even a teammate's worker appears in the owner's tab list.
    if ((!initial && !settled) || !paneKey) {
      return false
    }
    const identity = !initial && resolveStructuredWorkerIdentity(handle, db)
    const held = identity && holdStructuredWorker(identity, db)
    const worker = initial
      ? resolveStructuredWorkerAuthority(handle, db)
      : held && held.kind !== 'unverifiable'
        ? held
        : undefined
    const active = db.getActiveDispatchForIdentity(handle, paneKey)
    const dispatch = initial ? active : db.getLatestDispatchForTerminal(handle, paneKey)
    const bound = initial ?? settled
    if (!initial) {
      const row = host?.deps.store.getConversation(session)
      if (
        active ||
        !dispatch ||
        !interactive ||
        interactive.conversation ||
        !host ||
        getStructuredAgentSessionHost() !== host ||
        !host.isSessionTabVisible(session) ||
        row?.location.executionHostId !== LOCAL_EXECUTION_HOST_ID ||
        row.location.workspaceId !== workspace ||
        runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(session)) ||
        !freshOwnerFollowup(
          dispatch,
          interactive.turn,
          admitted && liveAtStart ? interactive.turn.turnItemId : work?.activeTurn()?.item.itemId
        )
      ) {
        return false
      }
    }
    if (
      !worker ||
      worker.running.sessionId !== session ||
      worker.identity.sessionId !== orcaSessionId ||
      worker.identity.worktreeId !== workspace ||
      worker.identity.paneKey !== paneKey ||
      !bound ||
      dispatch?.id !== bound.id ||
      dispatch.consumer_generation !== bound.consumer_generation ||
      (initial && dispatch.capability_revoked_at !== null) ||
      dispatch.process_incarnation !== worker.identity.processIncarnation ||
      dispatch.assignee_orca_session_id !== orcaSessionId ||
      runStarter(dispatch) !== 'owner' ||
      !actsOnlyForOwner(dispatch.acts_for) ||
      dispatch.creator_turn_source === 'connector'
    ) {
      return false
    }
    const run = db.getRun(dispatch.run_id)
    if (
      !run ||
      isPeerCoordinatorAddress(run.coordinator_handle) ||
      (run.coordinator_handle && runtime.teammateOfTerminalHandle(run.coordinator_handle))
    ) {
      return false
    }
    const recipient = currentRunCoordinatorOrcaSessionId(run)
    // An independent owner follow-up in the project no longer reports to the old desk.
    if (!initial) {
      return true
    }
    if (!recipient) {
      return !coordinator
    }
    const bot = botOfSession(runtime.bots, recipient)
    if (recipient !== coordinator || bot?.id !== principal?.id) {
      return false
    }
    if (isBotGroupMemberSession(recipient)) {
      const op = runtimeBotGroups(runtime).store.workerOperation(dispatch.id)
      return (
        !!bot &&
        !!op &&
        bot.investmentSource?.workspace === workspace &&
        !!binding &&
        binding.current() &&
        privateAudience(runtime, bot, recipient) &&
        ownerPost(runtime, bot, recipient, op)
      )
    }
    if (source && (!binding || !binding.current())) {
      return false
    }
    return (
      !runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(recipient)) &&
      (!bot || (!bot.sharedFrom && privateBot(bot)))
    )
  }
  return Object.assign(current, {
    direct: liveAtStart,
    coordinator:
      principal && coordinator
        ? { session: coordinator, workspace: folderWorkspaceKey(principal.folderWorkspaceId) }
        : undefined
  })
}
