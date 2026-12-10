import type { ChatSubmission } from "./submission";

export const MEMORY_BUSY = Symbol("memory_busy");
export const REPLY_FAILED = Symbol("reply_failed");
/**
 * Offline queue hold. Compared by identity so a language change does not strand the queue.
 * The queue's prop stays `QueueHold`: the chat view maps this symbol to the localized sentence.
 */
export const OFFLINE_WAIT = Symbol("offline_wait");
export type QueueHold = string | typeof MEMORY_BUSY | typeof REPLY_FAILED | null;
export type StoredQueueHold = QueueHold | typeof OFFLINE_WAIT;

export type ChatDraftSessionState = {
  queued: Record<string, ChatSubmission[]>;
  holds: Record<string, StoredQueueHold>;
  consumeThreads: Record<string, boolean>;
  /**
   * How many distinct failed runs this thread has settled.
   * A second failure keeps the same hold symbol, so send intent compares this counter.
   */
  terminalGeneration: Record<string, number>;
  /**
   * "open" while a run is streaming, "settled" after that run's failure
   * was counted. The stored message id can change; it is not a new run.
   */
  terminalRun: Record<string, string>;
  /** `${assistant count}:${latest assistant id}` already settled. Idle id swaps stay on this reply. */
  settledAssistant: Record<string, string>;
  /** Assistant identity that opened the current run. A refusal that restores the old id does not match it. */
  openedAssistant: Record<string, string>;
  /** Queue item ids that may dispatch, in the order they became ready. The open visit sends the queue head once. */
  ready: Record<string, string[]>;
  /** Queue item id currently claimed for admission on this thread (shared across remounts and visits). */
  claiming: Record<string, string | null>;
  /** Open inline edits on queued messages (`threadId -> itemId -> draftText`), preserved across remounts until explicit Save, Cancel, or Remove. */
  editingQueued: Record<string, Record<string, string>>;
  /** Monotonic per-item draft edit generation (`threadId -> itemId -> gen`), fencing Save completion so newer keystrokes are never wiped. */
  editingQueuedGen: Record<string, Record<string, number>>;
};
export type ChatDraftSession = ReturnType<typeof createChatDraftSession>;

/** One app-owned state per Loupist, observed by every visit to its Chat view. */
export function createChatDraftSession() {
  let state: ChatDraftSessionState = { queued: {}, holds: {}, consumeThreads: {}, terminalGeneration: {}, terminalRun: {}, settledAssistant: {}, openedAssistant: {}, ready: {}, claiming: {}, editingQueued: {}, editingQueuedGen: {} };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    update: (updater: (current: ChatDraftSessionState) => ChatDraftSessionState) => {
      const next = updater(state);
      if (next === state) return;
      state = next;
      listeners.forEach((listener) => listener());
    },
  };
}
