import { isEmptyChatThreadId } from "../app/emptyChat";
import type { ComposerChip } from "./composerChips";
import { OFFLINE_WAIT, REPLY_FAILED, REPLY_STOPPED, type StoredQueueHold } from "./draftSession";

/** Text still in the composer after a send. An unchanged prompt clears; a longer one keeps the suffix. */
export function remainingDraftPrompt(current: string, submitted: string): string {
  if (current.trim() === submitted.trim()) return "";
  if (submitted && current.startsWith(submitted)) return current.slice(submitted.length).trimStart();
  return current;
}

export type SendAction = "noop" | "steer" | "enqueue" | "promote_bot_deep" | "dispatch_existing" | "promote_draft";

export type SendActionInput = {
  hasText: boolean;
  hasFiles: boolean;
  workspaceAvailable: boolean;
  modelAvailable: boolean;
  running: boolean;
  bare: boolean;
  retry: boolean;
  home: boolean;
  deepSkillEnabled: boolean;
  /** The message selects deep research, either by chip or by the composer's deep-research text. */
  selectsDeep: boolean;
  saving: boolean;
  hasArtifact: boolean;
  hasPins: boolean;
  hasDeepRequest: boolean;
  hasThread: boolean;
  emptyThread: boolean;
};

/** The branch `send` takes before any await. `selectsDeep` is computed by the caller. */
export function classifySendAction(input: SendActionInput): SendAction {
  if ((!input.hasText && !input.hasFiles) || !input.workspaceAvailable) return "noop";
  const promoteBotDeep = input.home && !input.bare && !input.retry && input.deepSkillEnabled && input.selectsDeep;
  if ((!input.running || promoteBotDeep) && !input.modelAvailable) return "noop";
  if (input.running && (input.bare || input.retry)) return "noop";
  if (input.running && !promoteBotDeep) {
    if (input.home || input.saving || input.hasArtifact || input.hasPins || input.hasFiles || input.hasDeepRequest) return "enqueue";
    if (!input.hasText || !input.hasThread || input.emptyThread) return "noop";
    return "steer";
  }
  if (promoteBotDeep) return "promote_bot_deep";
  if (input.hasThread && !input.emptyThread) return "dispatch_existing";
  return "promote_draft";
}

export type DraftCleanup = {
  remainingPrompt: string;
  remainingChips: readonly ComposerChip[];
  consumeArtifactThreadId?: string;
};

/** What a send leaves in the draft. Bot deep-research promotion subtracts chips by identity and consumes the artifact on the Bot thread. */
export function planPostSendDraftCleanup(input: {
  promoteBotDeep: boolean;
  currentPrompt: string;
  submittedText: string;
  chips: readonly ComposerChip[];
  submittedChips: readonly ComposerChip[];
  hasArtifact: boolean;
  originThreadId?: string;
  targetThreadId?: string;
}): DraftCleanup {
  const remainingPrompt = remainingDraftPrompt(input.currentPrompt, input.submittedText);
  if (input.promoteBotDeep) {
    return {
      remainingPrompt,
      remainingChips: input.chips.filter((chip) => !input.submittedChips.includes(chip)),
      ...(input.hasArtifact ? { consumeArtifactThreadId: input.originThreadId } : {}),
    };
  }
  return {
    remainingPrompt,
    remainingChips: input.chips,
    ...(input.hasArtifact ? { consumeArtifactThreadId: input.targetThreadId } : {}),
  };
}

export type QueueSettle =
  | { action: "hold"; hold: StoredQueueHold }
  | { action: "dispatch_next" }
  | { action: "noop" };

/** What a settled reply does to the queue. An existing hold is left alone. */
export function resolveQueueHoldOnSettle(input: {
  lastStatus: string | undefined;
  online: boolean;
  hasExistingHold: boolean;
  queuedCount: number;
}): QueueSettle {
  if (input.lastStatus !== "complete" && input.lastStatus !== "aborted" && input.lastStatus !== "error") return { action: "noop" };
  if (input.hasExistingHold) return { action: "noop" };
  if (input.lastStatus === "aborted") return { action: "hold", hold: REPLY_STOPPED };
  if (input.lastStatus === "error") return { action: "hold", hold: REPLY_FAILED };
  if (!input.online) return { action: "hold", hold: OFFLINE_WAIT };
  if (input.queuedCount > 0) return { action: "dispatch_next" };
  return { action: "noop" };
}

export type DraftViewState = {
  shownThreadId: string | undefined;
  serial: number;
  promotedViews: ReadonlyMap<string, string>;
};

/**
 * View identity for the composer. Promoting an empty draft keeps `draft:${serial}` for the new thread.
 * Calling this again with the same id returns the same state, so a second render does not advance the serial.
 */
export function transitionDraftViewState(
  prev: DraftViewState,
  activeThreadId: string | undefined,
  promotingThreadIds: ReadonlySet<string> | null,
): DraftViewState {
  if (prev.shownThreadId === activeThreadId) return prev;
  const from = prev.shownThreadId;
  let serial = prev.serial;
  let promotedViews = prev.promotedViews;
  if (
    activeThreadId
    && !isEmptyChatThreadId(activeThreadId)
    && isEmptyChatThreadId(from)
    && promotingThreadIds
    && !promotingThreadIds.has(activeThreadId)
  ) {
    const next = new Map(promotedViews);
    next.set(activeThreadId, `draft:${serial}`);
    promotedViews = next;
  } else if (!activeThreadId || isEmptyChatThreadId(activeThreadId)) {
    serial += 1;
  }
  return { shownThreadId: activeThreadId, serial, promotedViews };
}

export function draftViewKey(state: DraftViewState, activeThreadId: string | undefined): string {
  if (activeThreadId && !isEmptyChatThreadId(activeThreadId)) return state.promotedViews.get(activeThreadId) ?? activeThreadId;
  return `draft:${state.serial}`;
}
