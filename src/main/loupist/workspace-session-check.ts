import { actsForOwner } from '../../shared/bots/bot-acts-for'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import type { OrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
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
  resolveStructuredWorkerAuthority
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

export function workspaceSessionCheck(
  runtime: OrcaRuntimeService,
  workspace: string,
  session: OrcaSessionId,
  party = resolveOrcaSessionParty(session, runtime.getOrchestrationDb())
) {
  const db = runtime.getOrchestrationDb()
  const { terminalHandle: handle, paneKey, orcaSessionId } = party
  const initial = handle && paneKey ? db.getActiveDispatchForIdentity(handle, paneKey) : undefined
  return () => {
    if (
      runtime.getOrchestrationDb() !== db ||
      runtime.chatTabPersonOf(session) !== 'owner' ||
      runtime.teammateChatTabSessionIds().has(session)
    ) {
      return false
    }
    if (!handle) {
      return !isRecordedStructuredWorkerSession(orcaSessionId, db)
    }
    // Outside a bot home even a teammate's worker appears in the owner's tab list.
    if (!initial || !paneKey) {
      return false
    }
    const worker = resolveStructuredWorkerAuthority(handle, db)
    const dispatch = db.getActiveDispatchForIdentity(handle, paneKey)
    if (
      !worker ||
      worker.running.sessionId !== session ||
      worker.identity.sessionId !== orcaSessionId ||
      worker.identity.worktreeId !== workspace ||
      worker.identity.paneKey !== paneKey ||
      dispatch?.id !== initial.id ||
      dispatch.consumer_generation !== initial.consumer_generation ||
      dispatch.capability_revoked_at !== null ||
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
    if (!recipient) {
      return true
    }
    const bot = botOfSession(runtime.bots, recipient)
    return (
      !isBotGroupMemberSession(recipient) &&
      !runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(recipient)) &&
      (!bot || (!bot.sharedFrom && privateBot(bot)))
    )
  }
}
