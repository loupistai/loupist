import type { ChatApproval, ChatQuestion } from "../contracts/chat";
import type { AttentionItem, AttentionSnapshot } from "../contracts/attention";
import type { MockLoupistBridge } from "../bridge/mockBridge";
import type { LoupistBridge, ScheduledTaskListItem } from "../types";

/** Controllable host transport for timing tests. A publish is a committed host revision. */
export function attentionTransport(initial: AttentionItem[] = []) {
  let snapshot: AttentionSnapshot = { epoch: "test-host", revision: 1, items: initial, tasks: [], handoffs: {}, resolved: [], unavailableScopes: [] };
  const listeners = new Set<(value: AttentionSnapshot) => void>();
  const transport: Pick<LoupistBridge, "attentionList" | "onAttentionChanged"> = {
    attentionList: async () => snapshot,
    onAttentionChanged: (listener, ready) => { listeners.add(listener); ready(); return () => { listeners.delete(listener); }; },
  };
  function commit(patch: Partial<AttentionSnapshot>) {
    snapshot = { ...snapshot, revision: snapshot.revision + 1, ...patch };
  }
  function notify(value = snapshot) { for (const listener of listeners) listener(value); }
  function publish(patch: Partial<AttentionSnapshot>) { commit(patch); notify(); }
  return { transport, publish, commit, notify };
}

export function requestRow(owner: string, chat: string, message: string, request: ChatQuestion | ChatApproval): AttentionItem {
  return { loupistId: owner, scope: { loupist: owner }, loupistName: owner, recordId: request.requestId, chatId: chat,
    messageId: message, atMs: request.requestedAtMs, ...("question" in request ? { kind: "question", title: request.question, question: request } :
      { kind: "interactiveApproval", title: request.toolName, approval: request }) };
}

export function installTasks(bridge: MockLoupistBridge, rows: ScheduledTaskListItem[]) {
  for (const { latest_run, ...task } of rows) {
    bridge.installScheduledTask(task, latest_run ? [{ ...latest_run, task_id: task.id, loupist_id: task.loupist_id }] : []);
  }
}
