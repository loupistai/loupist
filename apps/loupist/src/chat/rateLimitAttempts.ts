import type { ChatMessage } from "../types";
import { BUSY_RETRY_SECONDS } from "./turnView";

/** Replacements after the second busy answer are manual, so the remembered ids stop there. */
const MAX_REMEMBERED = BUSY_RETRY_SECONDS.length + 1;

type AttemptState = {
  /** Rate-limited response ids a retry already replaced in the current streak. */
  ids: Set<string>;
  /** The completed assistant message that bounds this streak, when one has been seen. */
  boundedBy: string | null;
};

const attempts = new WeakMap<object, AttemptState>();

/**
 * Failures newer than the latest completed assistant answer.
 * An older completed answer does not end the streak; only a completion after those failures does.
 * A streaming replacement is not a new boundary, so it must not look like the streak ended.
 */
function streak(messages: readonly ChatMessage[]): { failed: string[]; boundary: string | null } {
  const failed: string[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "assistant") continue;
    if (message.status === "streaming") continue;
    if (message.status === "complete") return { failed, boundary: message.id };
    if (message.status === "error" && message.failure_kind === "rate_limited") failed.push(message.id);
    else break;
  }
  return { failed, boundary: null };
}

/** Distinct busy responses since the last new completion. Reading does not record anything. */
export function rateLimitAttempt(owner: object, messages: readonly ChatMessage[]): number {
  const { failed, boundary } = streak(messages);
  if (failed.length === 0) return 1;
  const state = attempts.get(owner);
  const remembered = state && boundary === state.boundedBy ? state.ids : [];
  const seen = new Set(remembered);
  for (const id of failed) seen.add(id);
  return seen.size;
}

/** Remember replaced busy responses on the chat that owns them. A new completion starts a fresh streak. */
export function noteRateLimitAttempt(owner: object, messages: readonly ChatMessage[]): void {
  let state = attempts.get(owner);
  if (!state) {
    state = { ids: new Set(), boundedBy: null };
    attempts.set(owner, state);
  }
  const { failed, boundary } = streak(messages);
  if (boundary !== state.boundedBy) {
    state.ids.clear();
    state.boundedBy = boundary;
  }
  if (failed.length === 0) return;
  for (const id of failed) {
    if (state.ids.size >= MAX_REMEMBERED) break;
    state.ids.add(id);
  }
}

/** Drop remembered attempts when the chat session is released. */
export function disposeRateLimitAttempts(owner: object): void {
  attempts.delete(owner);
}
