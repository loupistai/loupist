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

/**
 * Moves one visible row by `offset` among the rows on screen.
 * A hidden starting item stays in its stored slot, so the move skips it
 * instead of trading places with it. An unknown id, a zero offset, or a
 * destination past either visible end leaves the list unchanged.
 */
export function moveVisibleQueuedItem<T extends { id: string }>(
  items: readonly T[],
  id: string,
  offset: number,
  hiddenId?: string | null,
): T[] {
  if (offset === 0) return items.slice();
  const slots: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (items[index]!.id !== hiddenId) slots.push(index);
  }
  const from = slots.findIndex((index) => items[index]!.id === id);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= slots.length) return items.slice();
  const visible = slots.map((index) => items[index]!);
  const [moved] = visible.splice(from, 1);
  visible.splice(to, 0, moved!);
  const next = items.slice();
  for (let slot = 0; slot < slots.length; slot += 1) next[slots[slot]!] = visible[slot]!;
  return next;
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
