import type { BotInboxItem } from "./generated";

/** Apply a receipt, event or snapshot to one Home. A late snapshot cannot regress a newer event. */
export function mergeBotInboxItems(
  current: readonly BotInboxItem[],
  updates: readonly BotInboxItem[],
): BotInboxItem[] {
  const byUuid = new Map(current.map((item) => [item.client_uuid, item]));
  for (const item of updates) {
    const prior = byUuid.get(item.client_uuid);
    if (!prior || prior.revision < item.revision) byUuid.set(item.client_uuid, item);
  }
  return [...byUuid.values()].sort((a, b) => a.seq - b.seq);
}
