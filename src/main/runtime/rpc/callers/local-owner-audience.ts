import type { SendBotRequestArgs } from '../methods/orchestration/messaging/bot-request-send-args'
import type { Bot } from '../../../../shared/bot-types'
import { parseOrcaSessionAddress } from '../../../../shared/agent-session/identity/orca-session-address'
import { isBotGroupMemberSession, type BotGroup } from '../../../../shared/bots/bot-group'
import { isBotGroupPersonPost } from '../../../../shared/bots/bot-group-turn-takeovers'
import { privateBot } from '../../../../shared/loupist/private-bot'
import { chatPaneKey } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { runtimeBotGroups } from '../../../bots/bot-group-runtime'
import { groupOperationTurn, isGroupTurnStopped } from '../../../bots/bot-group-stopped-turn'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../orca-runtime'
import type { BotActingTurn } from '../../../bots/access/bot-request-asker'
import { botRequestRecord } from '../methods/orchestration/messaging/bot-request-record'

export function privateRoster(
  group: Pick<BotGroup, 'members' | 'remoteMembers'>,
  bots: readonly Bot[]
) {
  return (
    !group.remoteMembers?.length &&
    group.members.length > 0 &&
    group.members.every((member) => {
      const bot = bots.find((b) => b.id === member.botId)
      return bot && privateBot(bot)
    })
  )
}

export function localRecipient(runtime: OrcaRuntimeService, session: string) {
  return (
    !runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(session)) &&
    !runtime.teammateChatTabSessionIds().has(session)
  )
}

export function privateAudience(runtime: OrcaRuntimeService, bot: Bot, session: string) {
  const bots = runtime.bots.list()
  const live = bots.find((b) => b.id === bot.id)
  const row = getStructuredAgentSessionHost()?.deps.store.getConversation(session)
  if (
    !runtime.bots.enabled() ||
    !live ||
    !privateBot(live) ||
    live.createdAt !== bot.createdAt ||
    live.projectId !== bot.projectId ||
    live.folderWorkspaceId !== bot.folderWorkspaceId ||
    live.chatSessionId !== bot.chatSessionId ||
    live.investmentSource?.workspace !== bot.investmentSource?.workspace ||
    live.investmentSource?.fingerprint !== bot.investmentSource?.fingerprint ||
    live.investmentSource?.selectedAt !== bot.investmentSource?.selectedAt ||
    row?.location.workspaceId !== folderWorkspaceKey(bot.folderWorkspaceId) ||
    row.location.executionHostId !== LOCAL_EXECUTION_HOST_ID ||
    !localRecipient(runtime, session) ||
    runtime.chatTabPersonOf(session) !== 'owner'
  ) {
    return false
  }
  if (!isBotGroupMemberSession(session)) {
    return true
  }
  const store = runtimeBotGroups(runtime).store
  const seat = store.memberOf(session)
  if (!seat || seat.member.botId !== bot.id) {
    return false
  }
  return [seat.group, store.get(seat.group.id)].every(
    (room) =>
      privateRoster(room, bots) && room.members.every((m) => localRecipient(runtime, m.sessionId))
  )
}

export function ownerPost(
  runtime: OrcaRuntimeService,
  bot: Bot,
  session: string,
  operation?: string,
  runId?: string
) {
  if (!isBotGroupMemberSession(session)) {
    return true
  }
  const groups = runtimeBotGroups(runtime)
  const seat = groups.store.memberOf(session)
  const found = operation && groupOperationTurn(groups, session, operation)
  if (
    !seat ||
    !found ||
    found.turn.botId !== bot.id ||
    found.turn.error ||
    found.turn.mailbox ||
    found.message.groupId !== seat.group.id ||
    found.message.threadId !== seat.threadId ||
    found.message.createdAt < (bot.investmentSource?.selectedAt ?? 0) ||
    isGroupTurnStopped(groups, found.message, found.turn)
  ) {
    return false
  }
  const { message } = found
  return runId
    ? message.automationRun?.runId === runId
    : message.localOwnerRevision === seat.group.revision && isBotGroupPersonPost(message)
}

// A queued room card loses the sender stamp. Only its original local room operation can replace it.
export function roomOwnerTurn(
  runtime: OrcaRuntimeService,
  bot: Bot,
  session: string,
  turn: BotActingTurn
): BotActingTurn {
  return turn.queuedUserPost &&
    turn.singleMessage &&
    isBotGroupMemberSession(session) &&
    ownerPost(runtime, bot, session, turn.rootOperation)
    ? { ...turn, typedByPerson: true }
    : turn
}

export function directOwner(turn: BotActingTurn) {
  return (
    !!(turn.typedByPerson || turn.localOwnerSend) &&
    !turn.typedByAnother &&
    !turn.readBack &&
    !turn.automationRun &&
    !turn.actingOnRequestId &&
    !turn.wokenAt &&
    !turn.origin &&
    !turn.originPlace &&
    (turn.typedByOwner || turn.askers.length > 0) &&
    turn.askers.every((a) => a.kind === 'owner')
  )
}

// Only an admitted question can carry a read grant. Its response goes to the original chat.
export function linkedQuestion(
  runtime: OrcaRuntimeService,
  bot: Bot,
  session: string,
  target: Bot,
  turn: BotActingTurn
) {
  const source = bot.investmentSource
  const other = target.investmentSource
  if (
    !source ||
    !other ||
    !privateBot(bot) ||
    !privateBot(target) ||
    source.fingerprint !== other.fingerprint ||
    (!isBotGroupMemberSession(session) && !turn.typedByOwner) ||
    !turn.singleMessage ||
    !directOwner(roomOwnerTurn(runtime, bot, session, turn)) ||
    (turn.rootObservedAt ?? -1) < Math.max(source.selectedAt, other.selectedAt) ||
    !privateAudience(runtime, bot, session) ||
    !ownerPost(runtime, bot, session, turn.rootOperation)
  ) {
    return
  }
  return {
    session,
    operation: turn.rootOperation,
    fingerprint: source.fingerprint,
    selectedAt: source.selectedAt,
    targetSelectedAt: other.selectedAt
  }
}

export function questionCurrent(
  runtime: OrcaRuntimeService,
  bot: Bot,
  session: string,
  id: string
) {
  const db = runtime.getOrchestrationDb()
  const record = botRequestRecord(db, id)
  const grant = record?.linkedRead
  if (
    !grant ||
    !record ||
    record.purpose !== 'question' ||
    record.toBotId !== bot.id ||
    record.conversation ||
    record.fromWorker ||
    record.fromPairedComputer ||
    record.origin ||
    record.originPlace ||
    record.askedInConversation ||
    record.answersRequest ||
    !record.askers.length ||
    record.askers.some((a) => a.kind !== 'owner') ||
    db.getBotRequestOutcome(id) !== null
  ) {
    return false
  }
  const mail = db.getMessageById(id)
  const sender = runtime.bots.list().find((b) => b.id === record.fromBotId)
  if (
    !sender ||
    !mail ||
    parseOrcaSessionAddress(mail.from_handle) !== grant.session ||
    parseOrcaSessionAddress(mail.to_handle) !== session ||
    sender.investmentSource?.fingerprint !== grant.fingerprint ||
    sender.investmentSource.selectedAt !== grant.selectedAt ||
    bot.investmentSource?.fingerprint !== grant.fingerprint ||
    bot.investmentSource.selectedAt !== grant.targetSelectedAt ||
    !privateAudience(runtime, sender, grant.session) ||
    !ownerPost(runtime, sender, grant.session, grant.operation)
  ) {
    return false
  }
  const group = record.group
  const origin = { session: grant.session, workspace: folderWorkspaceKey(sender.folderWorkspaceId) }
  if (!group) {
    return !isBotGroupMemberSession(session) && !isBotGroupMemberSession(grant.session) && origin
  }
  const seat = runtimeBotGroups(runtime).store.memberOf(session)
  return (
    seat?.group.id === group.id &&
    group.targetSessionId === session &&
    group.sourceSessionId === grant.session &&
    (seat.member.stoppedThroughSequence ?? 0) < group.rootSequence &&
    origin
  )
}

export function questionGrant(args: SendBotRequestArgs, target: Bot, purpose: string) {
  const { runtime, acting, teammate } = args
  if (
    purpose !== 'question' ||
    !acting.bot ||
    !acting.sessionId ||
    acting.worker ||
    args.pairedSender ||
    args.pairedDevice ||
    acting.conversation ||
    teammate
  ) {
    return {}
  }
  const linkedRead = linkedQuestion(runtime, acting.bot, acting.sessionId, target, acting.turn)
  return linkedRead ? { linkedRead } : {}
}
