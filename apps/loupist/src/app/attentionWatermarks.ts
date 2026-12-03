import { isAttentionObservation, type AttentionSnapshot } from "../contracts/attention";

const storageKey = "loupist.attention.dismissed.v1";
function read(): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return Object.fromEntries(Object.entries(value));
  } catch { /* A window without local preferences has nothing to migrate. */ }
  return {};
}

/** v1 used the empty title for the per-owner unread summary and a day for Journal. */
export function nextLegacyAcknowledgment(snapshot: AttentionSnapshot) {
  const entries = read();
  if (Object.keys(entries).length === 0) return;
  for (const item of snapshot.items) {
    if (!item.recordId || !isAttentionObservation(item)
      || snapshot.unavailableScopes.some(scope => scope !== "global" && scope.loupist === item.loupistId)) continue;
    const record = item.kind === "unreadResults" ? "" : item.recordId;
    const key = [item.kind, item.loupistId, record, ...(item.kind === "checkDue" ? [item.dueDate] : [])].join(":");
    const watermark = entries[key];
    if (typeof watermark !== "number" || !Number.isFinite(watermark)
      || (item.kind !== "checkDue" && watermark < item.atMs)) continue;
    return { item, remove: () => {
      const remaining = read();
      if (remaining[key] !== watermark) return;
      delete remaining[key];
      try { localStorage.setItem(storageKey, JSON.stringify(remaining)); } catch { /* Host commit is authoritative. */ }
    } };
  }
}
