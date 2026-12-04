import { attentionKey, useAttentionState } from "../../app/useAttention";
import type { AttentionItem, AttentionSnapshot } from "../../contracts/attention";
import type { ChatApproval, ChatQuestion } from "../../contracts/chat";
import type { ChatMessage, LoupistBridge } from "../../types";

/** A streamed receipt identifies its place in a turn. Only the committed host row can enable a decision. */
export function useAttentionRecord(
  bridge: LoupistBridge | undefined, owner: string | undefined, kind: AttentionItem["kind"], id: string,
  occurrence: { revision?: number; atMs?: number },
) {
  const state = useAttentionState(bridge);
  const matches = (item: AttentionItem) => item.kind === kind && item.recordId === id && item.loupistId === owner
    && (occurrence.revision === undefined || item.expectedRevision === occurrence.revision)
    && (occurrence.atMs === undefined || item.atMs === occurrence.atMs);
  const item = state.items.find(matches);
  const resolved = state.snapshot?.resolved.find(entry => matches(entry.item));
  const record = item ?? resolved?.item;
  const key = record && attentionKey(record);
  const unavailable = state.snapshot?.unavailableScopes.some(scope => typeof scope === "object" && scope.loupist === owner);
  const busy = Boolean(state.error || unavailable || key && state.submitting.has(key));
  return { item, resolved, key, busy };
}

export function belongsToTurn(item: AttentionItem, message: ChatMessage, sourceMessageId?: string) {
  if (item.messageId === message.id) return true;
  if (item.kind === "question" && message.progress?.questions?.some(q => q.requestId === item.recordId && q.requestedAtMs === item.atMs)) return true;
  if (item.kind === "interactiveApproval" && message.progress?.approvals?.some(a => a.requestId === item.recordId && a.requestedAtMs === item.atMs)) return true;
  if (item.runId && message.liveRunId) return item.runId === message.liveRunId;
  return message.status === "streaming" && sourceMessageId !== undefined && item.messageId === sourceMessageId;
}

/** A deadline may commit before the stream receives its terminal request event. */
export function committedRequest<T extends ChatQuestion | ChatApproval>(request: T, disposition?: string): T {
  return disposition === "expired" && request.state === "waiting" ? { ...request, state: "expired" } : request;
}

/** Persisted progress retains completed receipts. Active controls belong to the host's exact run or request. */
export function projectTurnRequests(message: ChatMessage, chatId: string | undefined, loupistId: string,
  snapshot: AttentionSnapshot | null, sourceMessageId?: string): ChatMessage {
  if (message.role !== "assistant") return message;
  const progress = message.progress;
  const questions = new Map(progress?.questions?.filter(row => row.state !== "waiting").map(row => [row.requestId, row]));
  const approvals = new Map(progress?.approvals?.filter(row => row.state !== "waiting").map(row => [row.requestId, row]));
  const include = (item: AttentionItem, disposition?: string) => {
    if (item.loupistId !== loupistId || item.chatId !== chatId || !belongsToTurn(item, message, sourceMessageId)) return;
    if (item.question) {
      const question = committedRequest(item.question, disposition);
      if (!disposition || question.state !== "waiting") {
        const placement = progress?.questions?.find(row => row.requestId === question.requestId)?.itemId;
        questions.set(question.requestId, placement ? { ...question, itemId: placement } : question);
      }
    }
    if (item.approval) {
      const approval = committedRequest(item.approval, disposition);
      if (!disposition || approval.state !== "waiting") {
        const placement = progress?.approvals?.find(row => row.requestId === approval.requestId)?.itemId;
        approvals.set(approval.requestId, placement ? { ...approval, itemId: placement } : approval);
      }
    }
  };
  snapshot?.resolved.forEach(entry => include(entry.item, entry.disposition));
  snapshot?.items.forEach(item => include(item));
  if (!questions.size && !approvals.size && !progress?.questions?.length && !progress?.approvals?.length) return message;
  return { ...message, progress: { startedAtMs: Date.parse(message.created_at), finishedAtMs: null, items: [], ...progress,
    questions: [...questions.values()], approvals: [...approvals.values()] } };
}
