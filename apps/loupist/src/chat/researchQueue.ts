import type { ChatMessage } from "../types";
import { botQueuedTurnKey, type ChatSubmission } from "./submission";

/**
 * A Research Session message that is starting now belongs in the conversation.
 * A hold, a failure, or being offline keeps it in Up next with its recovery actions.
 * Messages queued behind that start, or during a running reply, stay in Up next.
 */
export function researchSessionPendingQueue<T extends { id: string }>(
  queued: T[],
  claimingId: string | null | undefined,
  paused: boolean,
): { pending: T[]; starting: T | undefined } {
  if (paused || !claimingId) return { pending: queued, starting: undefined };
  const starting = queued.find((item) => item.id === claimingId);
  if (!starting) return { pending: queued, starting: undefined };
  return {
    pending: queued.filter((item) => item.id !== claimingId),
    starting,
  };
}

/** Draws the starting turn until the live transcript carries the same client id. */
export function withStartingResearchTurn(
  messages: ChatMessage[],
  messageKeys: string[],
  starting: ChatSubmission | undefined,
): { messages: ChatMessage[]; messageKeys: string[] } {
  if (!starting) return { messages, messageKeys };
  const key = botQueuedTurnKey(starting.id);
  if (messages.some((message) => message.id === key) || messageKeys.includes(key)) {
    return { messages, messageKeys };
  }
  const turn: ChatMessage = {
    id: key,
    role: "user",
    content: starting.text,
    created_at: starting.createdAt,
    status: "complete",
    ...(starting.asOf ? { as_of: starting.asOf } : {}),
  };
  return { messages: [...messages, turn], messageKeys: [...messageKeys, key] };
}
