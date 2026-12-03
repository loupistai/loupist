import i18n from "@/i18n";
import type { AttentionItem } from "../contracts/attention";
import type { LoupistBridge } from "../types";
import { attentionKey, currentAttention, submitAttention } from "./attentionStore";
import { currentVisit } from "./loupistVisit";
import { setProposalDecline } from "./proposalDecline";

const changed = () => new Error(i18n.t("app:attention.changed"));

export async function dismissAttentionItem(bridge: LoupistBridge, item: AttentionItem) {
  const { kind, loupistId, recordId } = item;
  if (!recordId) throw changed();
  const visit = kind === "proposal" ? currentVisit(loupistId)?.id : undefined;
  if (kind === "proposal" && visit === undefined) throw changed();
  await submitAttention(bridge, item, async guard => {
    const write = () => bridge.attentionItemDismiss({
      ...guard, kind, loupist_id: loupistId, record_id: recordId, visit,
      expected_revision: item.expectedRevision, occurrence_at_ms: item.atMs, due_date: item.dueDate,
    });
    if (visit === undefined) return write();
    let committed: Awaited<ReturnType<typeof write>> | undefined;
    await setProposalDecline(bridge, loupistId, recordId, visit, {
      declined: true, current: () => currentVisit(loupistId)?.id === visit,
      write: async () => { committed = await write(); },
    });
    return committed;
  });
}

export async function undoProposalDecline(bridge: LoupistBridge, item: AttentionItem, visit: number) {
  const { loupistId, recordId } = item;
  if (!recordId || item.kind !== "proposal" || currentVisit(loupistId)?.id !== visit) throw changed();
  const snapshot = currentAttention(bridge).snapshot;
  const declined = snapshot?.resolved.find(row => row.disposition === "declinedThisVisit" && attentionKey(row.item) === attentionKey(item));
  const task = snapshot?.tasks.find(row => row.loupist_id === loupistId && row.id === recordId);
  if (!declined || task?.declined_in_visit !== visit) throw changed();
  await submitAttention(bridge, declined.item, guard => setProposalDecline(bridge, loupistId, recordId, visit, {
    declined: false, current: () => currentVisit(loupistId)?.id === visit,
    write: () => bridge.scheduledProposalSetDeclined({ ...guard, loupist_id: loupistId, task_id: recordId, visit, declined: false }),
  }));
}
