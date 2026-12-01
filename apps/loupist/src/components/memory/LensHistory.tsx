import i18n from "@/i18n";
import { formatDateTime, formatNumber, formatTime } from "@/i18n/format";
import { localizedValue } from "@/i18n/localized";
import { ArrowLeftIcon } from "lucide-react";
import type { ChatThread, KnowledgeCatalog } from "../../types";
import type { GrowthEvent, LearningReview, Principle } from "../../contracts/knowledge";
import type { PageView } from "../../contracts/lens";
import { Button } from "../ui/button";
import { historySectionHeading } from "../../knowledge/hostDefaults";
import { chatTitle } from "../../app/chatTitle";
import { day } from "./lensRows";

const t = i18n.getFixedT(null, "knowledge");

/** What History is built from. */
export type HistoryData = { principles: Principle[]; catalog: KnowledgeCatalog; sectionHistory: HistoryRow[]; reviews: LearningReview[]; events: GrowthEvent[] };

export type HistoryRow = { key: string; atMs: number; text: string; failed?: boolean; itemId?: string; map?: boolean };

export function sectionRows(page: PageView): HistoryRow[] {
  return page.history.filter(entry => ["added", "replaced", "retired"].includes(entry.outcome)).map(entry => {
    const section = historySectionHeading(entry);
    const label = entry.undoesOpId ? "undone" : entry.outcome === "added" ? "added" : entry.outcome === "replaced" ? "replaced"
      : entry.origin === "user" ? "forgot" : "retired";
    return { key: `section:${entry.opId}`, atMs: entry.createdAtMs, itemId: page.recordId,
      text: t(`memoryPage.history.${label}`, { section, page: page.title }) };
  });
}

export function historyRows(data: HistoryData, threads: readonly ChatThread[]): HistoryRow[] {
  const titles = new Map(data.catalog.lenses.map(lens => [lens.recordId, lens.title]));
  const rows: HistoryRow[] = [...data.sectionHistory];
  const filed = new Map<string, { atMs: number; chatId: string; recordIds: string[] }>();
  for (const event of data.events) {
    if ((event.kind !== "lens_created" && event.kind !== "lens_revised") || event.actor === "user" || !event.originChatId || !event.recordId) continue;
    const key = event.originMessageId ?? `${event.originChatId}:${event.atMs}`;
    const group = filed.get(key) ?? { atMs: event.atMs, chatId: event.originChatId, recordIds: [] };
    group.atMs = Math.max(group.atMs, event.atMs);
    if (!group.recordIds.includes(event.recordId)) group.recordIds.push(event.recordId);
    filed.set(key, group);
  }
  for (const [key, group] of filed) {
    const thread = threads.find(item => item.id === group.chatId);
    const first = group.recordIds.find(id => titles.has(id));
    rows.push({ key: `filed:${key}`, atMs: group.atMs, itemId: first,
      text: thread ? t("memoryPage.history.filedAfter", { chat: chatTitle(thread) }) : t("memoryPage.history.filed"), });
  }
  for (const event of data.events) {
    if (event.kind !== "schema_extended" && event.kind !== "schema_reduced") continue;
    const labels = event.origin && typeof event.origin === "object" && "labels" in event.origin ? event.origin.labels : undefined;
    const label = labels ? localizedValue(labels, i18n.language) ?? labels.en : event.summary;
    rows.push({ key: event.eventId, atMs: event.atMs, map: true, text: t(event.kind === "schema_extended" ? "memoryPage.history.vocabularyAdded" : "memoryPage.history.vocabularyRemoved", { labels: label }) });
  }
  for (const review of data.reviews) {
    const title = review.lensRecordId ? titles.get(review.lensRecordId) : undefined;
    if (review.status === "created" || review.status === "refined") rows.push({ key: review.reviewId, atMs: review.createdAtMs, text: title ? t("memoryPage.history.learnedMethod", { title }) : t("memoryPage.history.learnedUntitled"), itemId: title ? review.lensRecordId ?? undefined : undefined });
    else if (review.status === "deferred") {
      const label = review.reason === "principles_exceed_input_limit" ? "principlesInputLimit"
        : review.reason === "methods_exceed_input_limit" ? "methodsInputLimit" : "nothing";
      rows.push({ key: review.reviewId, atMs: review.createdAtMs, text: t(`memoryPage.history.${label}`) });
    }
    else if (review.status === "failed") rows.push({ key: review.reviewId, atMs: review.createdAtMs, text: t("memoryPage.history.failed"), failed: true });
  }
  for (const principle of data.principles) rows.push({ key: `principle:${principle.recordId}`, atMs: principle.createdAtMs, text: t("memoryPage.history.taught", { statement: principle.statement }), itemId: principle.recordId });
  // Names added by one answer (or one day without a chat) form one row.
  const groups = new Map<string, { atMs: number; count: number; chatId: string | null }>();
  for (const event of data.events) {
    if (event.origin && typeof event.origin === "object" && "kind" in event.origin && event.origin.kind === "memory_reset" && !event.recordId) rows.push({ key: event.eventId, atMs: event.atMs, text: t("memoryPage.history.reset") });
    if (event.kind !== "entity_added") continue;
    const key = event.originMessageId ?? `day:${new Date(event.atMs).toDateString()}`;
    const group = groups.get(key) ?? { atMs: event.atMs, count: 0, chatId: event.originChatId };
    group.count += 1;
    group.atMs = Math.max(group.atMs, event.atMs);
    groups.set(key, group);
  }
  for (const [key, group] of groups) {
    const found = group.chatId ? threads.find(thread => thread.id === group.chatId) : undefined;
    const chat = found ? chatTitle(found) : undefined;
    rows.push({ key: `names:${key}`, atMs: group.atMs, map: true, text: chat
      ? t("memoryPage.history.mapAdded", { count: group.count, formattedCount: formatNumber(group.count), source: chat })
      : t("memoryPage.history.mapAddedPlain", { count: group.count, formattedCount: formatNumber(group.count) }) });
  }
  rows.sort((a, b) => b.atMs - a.atMs);
  return rows.slice(0, 200);
}

export function History({ rows, selectedKey, onSelect }: { rows: readonly HistoryRow[]; selectedKey?: string; onSelect: (row: HistoryRow) => void }) {
  if (!rows.length) return <div className="memory-page-list"><p className="memory-empty">{t("lensPage.history.empty")}</p></div>;
  const days: { label: string; rows: HistoryRow[] }[] = [];
  for (const row of rows) {
    const label = day(row.atMs);
    if (days.at(-1)?.label !== label) days.push({ label, rows: [] });
    days.at(-1)!.rows.push(row);
  }
  return <div className="memory-page-list memory-history">
    {days.map(group => <section key={group.label} aria-label={group.label}>
      <h2 className="memory-section-label">{group.label}</h2>
      <ul>{group.rows.map(row => <li key={row.key}>
        <button type="button" className="memory-history-row" aria-current={row.key === selectedKey || undefined} data-failed={row.failed || undefined} onClick={() => onSelect(row)}>
          <span>{row.text}</span><time>{formatTime(row.atMs)}</time>
        </button>
      </li>)}</ul>
    </section>)}
  </div>;
}

/** The reader for a history row that is not a principle or method: names added, or a review that learned nothing. */
export function HistoryNote({ row, onOpenMap, onClose }: { row: HistoryRow; onOpenMap: () => void; onClose: () => void }) {
  return <article className="memory-reader memory-history-note" data-testid="memory-reader" aria-label={row.text}>
    <Button className="memory-reader-back" data-testid="memory-reader-back" variant="ghost" size="sm" onClick={onClose}><ArrowLeftIcon aria-hidden="true" />{t("memoryPage.tabs.history")}</Button>
    <p className="memory-history-note-date">{formatDateTime(row.atMs)}</p>
    <p className="memory-history-note-text">{row.text}</p>
    {row.failed ? <p className="memory-section-description">{t("memoryPage.history.failedDetail")}</p> : null}
    {row.map ? <Button variant="outline" size="sm" onClick={onOpenMap}>{t("memoryPage.history.openMap")}</Button> : null}
  </article>;
}
