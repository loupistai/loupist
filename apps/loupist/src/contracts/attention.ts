import type * as Wire from "./generated";
/** What waits across Loupists. A question comes from a live ask-the-user request in an existing chat. */
export type AttentionKind = Wire.AttentionKind;

export type AttentionSnapshot = Wire.AttentionSnapshot;
export type AttentionScope = Wire.AttentionScope;
export type AttentionResolution = Wire.AttentionResolution;
export type AttentionGuard = { snapshot_epoch: string; snapshot_revision: number };

export type AttentionItem = Wire.AttentionItem;
export type AttentionDismissRequest = Wire.AttentionDismissRequest;

export type AttentionNotifyRequest = {
  loupistId: string;
  chatId: string;
  /** Localized title; Rust adds the body from the stored answer. */
  title: string;
};

/** The origin, durable record or live request, and exact occurrence shown to the user. */
export const attentionKey = (item: AttentionItem) => JSON.stringify([
  item.kind, item.scope === "global" ? null : item.scope.loupist, item.recordId, item.chatId ?? null,
  item.expectedRevision ?? null, item.atMs, item.dueDate ?? null,
]);

const observations = new Set<AttentionItem["kind"]>(["lineCrossed", "unreadResults", "checkDue", "taskPaused", "triggerFailing"]);

export function isAttentionObservation(item: AttentionItem) { return observations.has(item.kind); }
