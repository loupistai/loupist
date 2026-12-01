import type { ChatProgress, ChatProgressPatch } from "../types";

export type ChatProgressStreamState = {
  progress: ChatProgress;
  sequence: number;
  /** Commentary already settled into the answer. A later append for one of these ids is not a gap. */
  settledIds?: ReadonlySet<string>;
};

export const applyChatProgressSnapshot = (
  state: ChatProgressStreamState | undefined,
  progress: ChatProgress,
  sequence = 0,
): ChatProgressStreamState =>
  state && sequence <= state.sequence
    ? state
    : { progress, sequence, ...(state?.settledIds ? { settledIds: state.settledIds } : {}) };

/**
 * Drops settled commentary from the live progress items without advancing the sequence.
 * The host's removal patch may still be in flight; recording the id lets that patch,
 * and any trailing `appendText` for the same id, apply instead of looking like a gap.
 */
export const pruneSettledCommentary = (
  state: ChatProgressStreamState | undefined,
  settledId: string,
): ChatProgressStreamState | undefined => {
  if (!state) return state;
  const already = state.settledIds?.has(settledId) ?? false;
  const present = state.progress.items.some((item) => item.id === settledId);
  if (already && !present) return state;
  const settledIds = new Set(state.settledIds);
  settledIds.add(settledId);
  if (!present) return { ...state, settledIds };
  return {
    ...state,
    settledIds,
    progress: { ...state.progress, items: state.progress.items.filter((item) => item.id !== settledId) },
  };
};

export const applyChatProgressPatch = (
  state: ChatProgressStreamState | undefined,
  patch: ChatProgressPatch,
): ChatProgressStreamState | undefined => {
  if (!state || patch.sequence !== state.sequence + 1) return state;

  const removeIds = new Set(patch.removeItemIds ?? []);
  const upserts = patch.upsertItems ?? [];
  const upsertById = new Map(upserts.map((item) => [item.id, item]));
  const appends = new Map<string, string>();
  for (const append of patch.appendText ?? []) {
    // Settled commentary already left the items list. Its trailing text is the answer, not a missing item.
    if (state.settledIds?.has(append.id)) continue;
    appends.set(append.id, (appends.get(append.id) ?? "") + append.text);
  }
  const seen = new Set<string>();
  let itemsChanged = removeIds.size > 0;
  const items: ChatProgress["items"] = [];
  for (const item of state.progress.items) {
    if (removeIds.has(item.id)) continue;
    if (state.settledIds?.has(item.id)) {
      itemsChanged = true;
      continue;
    }
    const replacement = upsertById.get(item.id);
    const appended = appends.get(item.id);
    if (replacement) {
      seen.add(item.id);
      if (replacement !== item) itemsChanged = true;
      items.push(replacement);
    } else if (appended !== undefined && item.kind === "commentary") {
      appends.delete(item.id);
      itemsChanged = true;
      items.push({ ...item, text: item.text + appended });
    } else {
      items.push(item);
    }
  }
  // An append for commentary this stream never saw is a gap: wait for the next snapshot.
  if (appends.size) return state;
  for (const item of upserts) {
    if (seen.has(item.id) || state.settledIds?.has(item.id)) continue;
    items.push(item);
    itemsChanged = true;
  }
  return {
    sequence: patch.sequence,
    ...(state.settledIds ? { settledIds: state.settledIds } : {}),
    progress: {
      ...state.progress,
      ...(patch.finishedAtMs === undefined
        ? {}
        : { finishedAtMs: patch.finishedAtMs }),
      ...(patch.activePlanPath === undefined ? {} : { activePlanPath: patch.activePlanPath }),
      ...(patch.plan === undefined ? {} : { plan: patch.plan }),
      ...(patch.approvals === undefined ? {} : { approvals: patch.approvals }),
      ...(patch.questions === undefined ? {} : { questions: patch.questions }),
      items: itemsChanged ? items : state.progress.items,
    },
  };
};
