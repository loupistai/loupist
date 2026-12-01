import type { ChatSubmission } from "../../chat/submission";
import { selectsDeepResearch } from "./deepResearch";

export type SteeringContext = {
  hasFiles: boolean;
  hasPins: boolean;
  hasSelectedArtifact: boolean;
  hasAsOf: boolean;
  hasDeepResearch: boolean;
  isPrivate?: boolean;
};

/**
 * Single source of truth for context that must wait for the next turn rather than
 * steering the response currently running.
 */
export function hasSteeringBlocker(context: SteeringContext): boolean {
  return context.hasFiles
    || context.hasPins
    || context.hasSelectedArtifact
    || context.hasAsOf
    || context.hasDeepResearch
    || Boolean(context.isPrivate);
}

/** Whether a queued submission can promote to steering the response currently running. */
export function canSteerQueuedItem(
  item: Pick<ChatSubmission, "text" | "privateChat" | "files" | "pins" | "selectedArtifact" | "asOf" | "deepResearch">,
  activePrivateChat?: boolean,
): boolean {
  const memoryMismatch = activePrivateChat !== undefined && item.privateChat !== activePrivateChat;
  return Boolean(item.text.trim()) && !hasSteeringBlocker({
    hasFiles: item.files.length > 0,
    hasPins: item.pins.length > 0,
    hasSelectedArtifact: Boolean(item.selectedArtifact),
    hasAsOf: Boolean(item.asOf),
    hasDeepResearch: Boolean(item.deepResearch) || selectsDeepResearch(item.text),
    isPrivate: item.privateChat || memoryMismatch,
  });
}
