// Whether a message in a bot's chat is one a person typed in Orca, read from Orca's own record of the
// send: never Orca's own message (a continue after a restart or a usage limit), an agent's, an
// automation's or a connector delivery's.
import type {
  AgentJournalMessageItem,
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalTypedBy } from '../../shared/agent-session/journal/agent-journal-typed-by'
import type { Bot } from '../../shared/bot-types'
import type { BotRequestPerson } from '../../shared/bots/bot-acts-for'
import { botHomeOpenable, botShareAskerOf } from '../../shared/bots/bot-home-of'

/** Whether a person sent a journal item, by Orca's record of the send. Made for one read of a chat's
 *  journal and dropped with it, so it never answers from submissions another read holds. */
export type PersonSends = (itemId: string, localStamp?: boolean) => boolean

/** Orca's sends by the journal item each became, indexed on the first lookup: one pass over the
 *  submissions however many messages a turn took. */
export function personSendsOf(submissions: readonly AgentJournalSubmission[]): PersonSends {
  let byItem: Map<string, AgentJournalSubmission> | undefined
  return (itemId, localStamp) => {
    byItem ??= sendsByItem(submissions)
    const sent = byItem.get(itemId)
    if (sent?.queuedMessageId !== undefined) {
      // The host delivers a card automatically, or a client steers it. Only the saved stamp proves its author.
      return (
        !!localStamp &&
        !sent.usageLimitContinuation &&
        (sent.origin === 'host' || sent.origin === 'client') &&
        (!sent.source || sent.source.kind === 'user')
      )
    }
    return sent !== undefined && isPersonSend(sent)
  }
}

// The earliest submission naming each item by its client key or its provider id, in one pass in
// submission order: a provider id an earlier send adopted wins over a later send's client key, as a
// search in order finds it. An empty provider id is still an id.
function sendsByItem(
  submissions: readonly AgentJournalSubmission[]
): Map<string, AgentJournalSubmission> {
  const byItem = new Map<string, AgentJournalSubmission>()
  for (const submission of submissions) {
    const key = agentJournalSubmissionKey(submission.clientMessageId)
    if (!byItem.has(key)) {
      byItem.set(key, submission)
    }
    const provider = submission.providerItemId
    if (typeof provider === 'string' && !byItem.has(provider)) {
      byItem.set(provider, submission)
    }
  }
  return byItem
}

function isPersonSend(sent: AgentJournalSubmission): boolean {
  // As the journal reads a personal send; Orca's continues name no sender and come from the host.
  return sent.source?.kind === 'user' || (sent.source === undefined && sent.origin === 'client')
}

function plainUserMessage(body: AgentJournalMessageItem): boolean {
  return (
    body.role === 'user' &&
    !body.from &&
    body.origin === undefined &&
    !body.asker &&
    !body.memorySource &&
    !body.automationRun &&
    !body.connectorDelivery &&
    !body.connectorConversation &&
    !body.carriedAskers?.length &&
    !body.carriedCards?.length
  )
}

function localOwnerBody(body: AgentJournalMessageItem): boolean {
  const stamp = body.typedBy
  return (
    plainUserMessage(body) &&
    (stamp?.by === 'host' ||
      (stamp?.by === 'agent' &&
        stamp.localOwner === true &&
        stamp.deviceId === undefined &&
        stamp.own === undefined))
  )
}

export function queueBatchTypist(
  cards: readonly { body: AgentJournalMessageItem }[]
): AgentJournalTypedBy | undefined {
  const other = cards.find(typedOnAnotherDevice)?.body.typedBy
  if (other?.by === 'device') {
    return { by: 'device', deviceId: other.deviceId, own: other.own }
  }
  const agent = other ?? cards.find(({ body }) => body.typedBy?.by === 'agent')?.body.typedBy
  if (cards.every(({ body }) => localOwnerBody(body))) {
    return agent ?? cards[0]?.body.typedBy
  }
  return agent?.by === 'agent' && agent.localOwner ? { by: 'agent' } : agent
}

export function localOwnerMessage(item: AgentJournalRenderItem, sends: PersonSends): boolean {
  return item.body.kind === 'message' && localOwnerBody(item.body) && sends(item.itemId, true)
}

/** A person typed it in Orca: an automation's run or event, agent mail and deliveries are marked. */
export function typedInOrcaByPerson(item: AgentJournalRenderItem, sends: PersonSends): boolean {
  const body = item.body
  return (
    body.kind === 'message' &&
    plainUserMessage(body) &&
    // Sent by an agent through Orca (its CLI stamps it): never a person, whatever its source says.
    body.typedBy?.by !== 'agent' &&
    sends(item.itemId, body.typedBy?.by === 'host')
  )
}

/** The owner typed it in Orca, as the host itself saw: at its own window. A paired device's account is
 *  only what it declares, so even one matching the host's is not proof; it never makes a turn the
 *  owner's over whom its conversation acts for. No stamp, or any device, is not. */
export function typedInOrcaByOwner(item: AgentJournalRenderItem, sends: PersonSends): boolean {
  const typedBy = item.body.kind === 'message' ? item.body.typedBy : undefined
  return typedBy?.by === 'host' && typedInOrcaByPerson(item, sends)
}

/** Typed on a paired device the host did not find on its own account (another account, or one it
 *  couldn't compare), by a person or by an agent's CLI over its pairing. Such a message never acts
 *  for the owner, whomever its conversation acts for. */
export function typedOnAnotherDevice(item: Pick<AgentJournalRenderItem, 'body'>): boolean {
  const typedBy = item.body.kind === 'message' ? item.body.typedBy : undefined
  return (
    (typedBy?.by === 'device' || (typedBy?.by === 'agent' && typedBy.deviceId !== undefined)) &&
    typedBy.own !== true
  )
}

/** Who typed a message in a shared agent's chat, as the host stamped it: the owner (at the host's own
 *  window, or on a paired device of their own account), or a teammate the agent is shared with (their
 *  share device's account); null for anyone else and for messages from before stamps. The one reading
 *  of a message's typist for whom it asks as. */
export function botMessageTypist(
  bot: Pick<Bot, 'shares'> | null,
  typedBy: AgentJournalTypedBy | undefined
): 'owner' | BotRequestPerson | null {
  // A share device never reads as the owner's own (`pairedDeviceTypist`).
  if (typedBy?.by === 'host' || (typedBy?.by === 'device' && typedBy.own === true)) {
    return 'owner'
  }
  const accountId = typedBy?.by === 'device' && typedBy.own !== true ? typedBy.accountId : undefined
  return bot && accountId && botHomeOpenable(bot, { accountId })
    ? botShareAskerOf(bot, accountId)
    : null
}

/** Typed by someone the host knows is not the owner: a teammate the agent is shared with, or a paired
 *  device (or an agent's CLI over its pairing) the host found on another account. Unlike
 *  `typedOnAnotherDevice`, a device the host couldn't compare with an account of its own (`orca serve`,
 *  an SSH or WSL host) is one its owner paired. Acting for the owner and the turn window keep the
 *  stricter `typedOnAnotherDevice` on purpose. */
export function typedByKnownOther(
  bot: Pick<Bot, 'shares'>,
  typedBy: AgentJournalTypedBy | undefined
): boolean {
  if (typedBy?.by !== 'host' && typedBy?.own === false) {
    return true
  }
  const typist = botMessageTypist(bot, typedBy)
  return typist !== null && typist !== 'owner'
}
