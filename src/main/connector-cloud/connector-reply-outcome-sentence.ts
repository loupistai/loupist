import type { JournalConnectorReplyOutcome } from '../../shared/agent-session/journal/journal-connector-reply'

// The kill-switch drain's own words for a row with no prose; the cloud words the outbox's.
const NO_ANSWER = 'No reply was written. Ask again if you still need one.'
const TOOLS_RAN_NOTE = 'Some actions may have run; check before asking again.'

/** What the thread reads for an outcome with no prose (design §5). */
export function outcomeSentence(
  outcome: JournalConnectorReplyOutcome,
  hostName: string,
  toolsRan?: boolean
): string {
  const displayHost = hostName === 'Orca' ? 'Loupist' : hostName
  switch (outcome) {
    case 'no_answer':
      return toolsRan ? `${NO_ANSWER} ${TOOLS_RAN_NOTE}` : NO_ANSWER
    case 'answered':
    case 'quiet':
      return `Done on ${displayHost}, without a written answer.`
    case 'interrupted':
    case 'failed':
      return `The agent on ${displayHost} stopped before it answered. Send again to retry.`
    case 'cancelled':
    case 'withdrawn':
    case 'stop_covered':
      return `Stopped on ${displayHost}.`
    case 'cleared':
      return 'The chat was cleared in Loupist before this was answered. Ask again.'
    case 'not_found':
      return `Loupist on ${displayHost} no longer has this request. Ask again.`
    case 'unattributed':
      return `Done on ${displayHost}, answered together with the earlier messages.`
  }
}
