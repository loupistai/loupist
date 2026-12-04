import type { ChatMessage, ScheduleReceipt } from "../types";

function collapseTurnScheduleReceipts(receipts: readonly ScheduleReceipt[]): ScheduleReceipt[] {
  const collapsed: ScheduleReceipt[] = [];
  const taskIndexById = new Map<string, number>();

  for (const receipt of receipts) {
    if ("question" in receipt) {
      collapsed.push(receipt);
      continue;
    }
    const existingIndex = taskIndexById.get(receipt.task_id);
    if (existingIndex === undefined) {
      taskIndexById.set(receipt.task_id, collapsed.length);
      collapsed.push(receipt);
      continue;
    }
    const prior = collapsed[existingIndex];
    if (receipt.action === "viewed" && prior && !("question" in prior)
      && prior.revision === receipt.revision && prior.action !== "viewed") {
      // A read can carry forward the action that produced this revision.
      collapsed[existingIndex] = { ...receipt, action: prior.action };
    } else {
      collapsed[existingIndex] = receipt;
    }
  }

  return collapsed;
}

/**
 * Keeps pending proposals on the turns that create or update them and hides
 * subsequent reads of the same task (`action: "viewed"`).
 * A standalone read can be the first visible receipt in older history. A later mutation can
 * still show its revision once. Intentional views of active schedules remain visible.
 */
export function dedupeConversationScheduleReceipts(
  messages: readonly ChatMessage[],
): ReadonlyArray<readonly ScheduleReceipt[] | undefined> {
  const seenAwaitingTaskIds = new Set<string>();
  const seenAwaitingMutationRevisions = new Set<string>();

  return messages.map((message) => {
    const rawReceipts = message.schedule_receipts;
    if (!rawReceipts?.length) return rawReceipts;

    const receipts = collapseTurnScheduleReceipts(rawReceipts);
    const kept: ScheduleReceipt[] = [];
    for (const receipt of receipts) {
      if ("question" in receipt || !receipt.awaiting_confirmation) {
        kept.push(receipt);
        continue;
      }
      const revisionKey = `${receipt.task_id}:${receipt.revision}`;
      const viewedAfterPriorProposal = receipt.action === "viewed" && seenAwaitingTaskIds.has(receipt.task_id);
      const viewedOnUnrelatedHandoff = receipt.action === "viewed" && Boolean(message.research_sessions?.length || message.research_session_id);
      const duplicateAwaitingRevision = seenAwaitingMutationRevisions.has(revisionKey);

      if (viewedAfterPriorProposal || viewedOnUnrelatedHandoff || duplicateAwaitingRevision) {
        continue;
      }
      kept.push(receipt);
      seenAwaitingTaskIds.add(receipt.task_id);
      if (receipt.action !== "viewed") seenAwaitingMutationRevisions.add(revisionKey);
    }

    return kept;
  });
}
