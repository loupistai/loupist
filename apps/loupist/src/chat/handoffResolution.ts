import type { AttentionItem, AttentionSnapshot } from "../contracts/attention";
import type { HandoffOutcome, HandoffResolution } from "../contracts/generated";
import type { ChatMessage } from "../types";
import { isLearningHandoffPost } from "./learningHandoff";

/** A task receipt can share the same prefix as a forwarded question. */
export function handoffResolutionId(message: ChatMessage): string | undefined {
  if (isLearningHandoffPost(message)) return message.learning_question?.handoff_id ?? message.id;
  if (message.role === "assistant" && message.host_composed && message.status === "complete"
    && message.id.startsWith("bot-handoff-") && !message.schedule_receipts?.length) return message.id;
}

/** The Research receipt and Bot post show the same disposition even when a source message is older. */
export function forwardedQuestion(snapshot: AttentionSnapshot | null, owner: string | undefined, id: string | undefined, fallback?: HandoffResolution) {
  const matches = (item: AttentionItem) => item.kind === "handoffQuestion" && item.loupistId === owner && item.recordId === id;
  const item = id ? snapshot?.items.find(matches) : undefined;
  const settled = id ? snapshot?.resolved.find(entry => matches(entry.item)) : undefined;
  const resolution = (owner && id ? snapshot?.handoffs[owner]?.find(row => row.handoff_id === id) : undefined) ?? fallback;
  const outcome: HandoffOutcome = item ? "pending"
    : resolution && resolution.outcome !== "pending" && resolution.outcome !== "unknown" ? resolution.outcome
    : settled?.disposition === "declined" || settled?.disposition === "expired" ? settled.disposition
    : "unknown";
  return { item, resolution, outcome, settledAt: settled?.atMs };
}
