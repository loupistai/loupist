import type { ChatFailureKind, ChatMessage, ChatThread } from "../types";
import { lastTurnMessageIndex } from "./turnMessages";

const runKey = (taskId: string, runId: string) => JSON.stringify([taskId, runId]);

/** Match a failed delivery to the first reply to that occurrence's saved request. */
export function scheduledDeliveryFailures(
  messages: readonly ChatMessage[],
  threads: readonly ChatThread[] | undefined,
  loupistId: string,
): ReadonlyMap<string, ChatFailureKind> {
  const byThread = new Map<string, Map<string, ChatMessage>>();
  for (const message of messages) {
    const delivery = message.delivery;
    if (delivery?.status !== "failed" || !delivery.run_thread_id) continue;
    let cards = byThread.get(delivery.run_thread_id);
    if (!cards) byThread.set(delivery.run_thread_id, cards = new Map());
    cards.set(runKey(delivery.task_id, delivery.run_id), message);
  }

  const failures = new Map<string, ChatFailureKind>();
  if (!byThread.size) return failures;
  for (const thread of threads ?? []) {
    const cards = byThread.get(thread.id);
    if (!cards || thread.loupist_id !== loupistId) continue;
    let index = lastTurnMessageIndex(thread.messages);
    while (index >= 0) {
      const reply = thread.messages[index]!;
      index = lastTurnMessageIndex(thread.messages, index);
      const request = thread.messages[index];
      if (reply.role !== "assistant" || reply.status !== "error" || !reply.failure_kind ||
          request?.role !== "user" || !request.scheduled) continue;
      const card = cards.get(runKey(request.scheduled.task_id, request.scheduled.run_id));
      if (card?.delivery && Date.parse(reply.created_at) <= card.delivery.finished_at_ms) {
        failures.set(card.id, reply.failure_kind);
      }
    }
  }
  return failures;
}
