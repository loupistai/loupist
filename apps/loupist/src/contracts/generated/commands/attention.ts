// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { ChatApproval } from "../chat/approvals";
import type { ChatQuestion } from "../chat/questions";
import type { HomeAsk, HomeOffer } from "../domain/chat";
import type { QuestionKind } from "../scheduled_tasks/types";

export type AccountAttentionIssue =
  | "needs_reconnect"
  | "plan_limit"
  | "plan_not_eligible"
  | "out_of_credit"
  | "disconnected";

export type AttentionDismissRequest = {
  loupist_id: string,
  kind: AttentionKind,
  record_id: string,
  visit?: number,
  snapshot_epoch?: string,
  snapshot_revision?: number,
  occurrence_at_ms?: number,
  due_date?: string,
  expected_revision?: number,
};

export type AttentionItem = {
  submitting?: boolean,
  scope: AttentionScope,
  questionKind?: QuestionKind,
  messageId?: string,
  runId?: string,
  expiresAtMs?: number,
  connectionId?: string,
  connectionName?: string,
  toolName?: string,
  approval?: ChatApproval,
  question?: ChatQuestion,
  ask?: HomeAsk,
  offer?: HomeOffer,
  kind: AttentionKind,
  loupistId: string,
  loupistName: string,
  /** The chat to open for an approval or a question. */
  chatId?: string,
  /** Stable host record or request identifier within this kind and scope. */
  recordId: string,
  /** Display-safe question, action or observation. */
  title: string,
  count?: number,
  dueDate?: string,
  daysUntilDue?: number,
  atMs: number,
  expectedRevision?: number,
  providerId?: string,
  accountIssue?: AccountAttentionIssue,
};

export type AttentionKind =
  | "approval"
  | "interactiveApproval"
  | "question"
  | "lineCrossed"
  | "savedKeyPermission"
  | "proposal"
  | "taskPaused"
  | "unreadResults"
  | "checkDue"
  | "triggerFailing"
  | "triggerUpdate"
  | "handoffQuestion"
  | "offer"
  | "ask"
  | "watchQuiet"
  | "watchLoud"
  | "accountAttention";

export type AttentionScope = "global" | { "loupist": string };

export type NotifyRequest = {
  loupistId: string,
  chatId: string,
  /** The localized title the renderer chose ("Quality Compounder finished"). */
  title: string,
};
