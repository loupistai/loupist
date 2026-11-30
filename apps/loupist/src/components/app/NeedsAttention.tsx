import i18n, { useTranslation } from "@/i18n";
import { formatDate, formatNumber, subjectName } from "@/i18n/format";
import { useEffect, useRef, useState } from "react";
import { XIcon } from "lucide-react";
import { SidebarGroup, SidebarGroupContent, SidebarGroupLabel } from "@/components/ui/sidebar";
import type { ChatThread, LoupistBridge } from "../../types";
import type { AttentionRow } from "../../app/useAttention";
import { scheduledTaskTitle } from "../briefings/scheduledPresentation";
import { chatTitle } from "../../app/chatTitle";
import type { AttentionItem } from "../../contracts/attention";

const t = i18n.getFixedT(null, "app");
const MAX_ROWS = 5;
const DISMISSED_STORAGE_KEY = "loupist.attention.dismissed.v1";
const MAX_DISMISSED = 200;

const BLOCKING_ATTENTION_KINDS = new Set<AttentionItem["kind"]>([
  "savedKeyPermission",
  "approval",
  "question",
]);

const OFFER_PRESET_KEYS = {
  "filings-and-results": "briefings:schedule.filings",
  "thesis-lines": "briefings:schedule.lines",
  "results-follow-up": "briefings:schedule.results",
  "week-in-review": "briefings:schedule.week",
  "price-move": "briefings:schedule.priceMoves",
  "fact-changes": "briefings:schedule.factChanges",
  "asset-daily": "briefings:schedule.learning.trackDaily",
} as const;

type OfferPresetSlug = keyof typeof OFFER_PRESET_KEYS;

type AttentionIdentity = Pick<AttentionItem, "kind" | "loupistId" | "recordId" | "chatId" | "title" | "dueDate">;

/** Due checks are one journal check on one date. The host restamps `atMs` on every refresh. */
export const attentionItemKey = (item: AttentionIdentity) => {
  const identity = `${item.kind}:${item.loupistId}:${item.recordId ?? item.chatId ?? item.title}`;
  return item.kind === "checkDue" ? `${identity}:${item.dueDate ?? ""}` : identity;
};

export function isDismissibleAttention(item: Pick<AttentionItem, "kind">): boolean {
  return !BLOCKING_ATTENTION_KINDS.has(item.kind);
}

let cachedDismissedRaw: string | null | undefined = undefined;
let cachedDismissedMap: Map<string, number> = new Map();
const settledListeners = new Set<() => void>();

function readDismissedMap(): ReadonlyMap<string, number> {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(DISMISSED_STORAGE_KEY) : null;
    if (raw === cachedDismissedRaw) return cachedDismissedMap;
    cachedDismissedRaw = raw;
    const next = new Map<string, number>();
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "number" && Number.isFinite(value)) next.set(key, value);
        }
      }
    }
    cachedDismissedMap = next;
    return cachedDismissedMap;
  } catch {
    return cachedDismissedMap;
  }
}

export function isAttentionDismissed(
  item: AttentionIdentity & Pick<AttentionItem, "atMs">,
  dismissed: ReadonlyMap<string, number>,
): boolean {
  if (!isDismissibleAttention(item)) return false;
  const at = dismissed.get(attentionItemKey(item));
  if (at === undefined) return false;
  // The same due date stays dismissed when the host recomputes `atMs`. Other rows compare the snapshot the user dismissed.
  if (item.kind === "checkDue") return true;
  return at >= item.atMs;
}

/** Records a durable dismissal watermark so the item drops from the sidebar, Bot tray, and palette together. */
export function settleAttention(item: AttentionIdentity & { atMs?: number }) {
  if (!isDismissibleAttention(item)) return;
  const current = new Map(readDismissedMap());
  const key = attentionItemKey(item);
  const watermark = item.atMs ?? Date.now();
  if (item.kind === "checkDue" ? current.has(key) : (current.get(key) ?? -Infinity) >= watermark) return;
  current.set(key, watermark);
  const entries = [...current.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_DISMISSED);
  cachedDismissedMap = new Map(entries);
  const serialized = JSON.stringify(Object.fromEntries(entries));
  cachedDismissedRaw = serialized;
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(DISMISSED_STORAGE_KEY, serialized);
  } catch {
    // Best-effort persistence.
  }
  for (const listener of settledListeners) listener();
}

/** Undo puts a declined proposal back without waiting for a reload. */
export function unsettleAttention(item: AttentionIdentity) {
  const current = new Map(readDismissedMap());
  if (!current.delete(attentionItemKey(item))) return;
  cachedDismissedMap = current;
  const serialized = JSON.stringify(Object.fromEntries(current.entries()));
  cachedDismissedRaw = serialized;
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(DISMISSED_STORAGE_KEY, serialized);
  } catch {
    // Best-effort persistence.
  }
  for (const listener of settledListeners) listener();
}

/** Optimistically dismisses an attention item and syncs durable host RPCs where supported. */
export function dismissAttentionItem(
  bridge: Pick<LoupistBridge, "botOfferDismiss" | "scheduledProposalSetDeclined">,
  item: AttentionItem,
) {
  if (!isDismissibleAttention(item)) return;
  settleAttention(item);
  if (item.kind === "offer" && item.recordId) {
    void bridge.botOfferDismiss({ loupistId: item.loupistId, offerId: item.recordId }).catch(() => undefined);
  } else if (item.kind === "proposal" && item.recordId) {
    void bridge.scheduledProposalSetDeclined({ loupist_id: item.loupistId, task_id: item.recordId, visit: Date.now(), declined: true }).catch(() => undefined);
  }
}

export function useSettledAttention(): ReadonlyMap<string, number> {
  const [, bump] = useState(0);
  useEffect(() => {
    const listener = () => bump((value) => value + 1);
    settledListeners.add(listener);
    return () => { settledListeners.delete(listener); };
  }, []);
  return readDismissedMap();
}
type Threads = Readonly<Record<string, readonly ChatThread[] | undefined>>;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight of a YYYY-MM-DD date in local time. */
const localDay = (date: string) => {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  return new Date(year!, (month ?? 1) - 1, day ?? 1).getTime();
};

/** "Friday" within a week ahead, else "Oct 29". */
function dueDay(date: string, nowMs: number) {
  const due = localDay(date);
  const today = new Date(nowMs); today.setHours(0, 0, 0, 0);
  const days = Math.round((due - today.getTime()) / DAY_MS);
  return days >= 0 && days < 7
    ? formatDate(due, { weekday: "long", year: undefined, month: undefined, day: undefined })
    : formatDate(due, { year: undefined, month: "short", day: "numeric" });
}

/** The connection an approval waits on: Rust titles it "Connection · tool_name", and the tool name is internal. */
function approvalConnection(title: string) {
  const at = title.lastIndexOf(" · ");
  return (at > 0 ? title.slice(0, at) : title).trim();
}

/** Translates Rust's "{assetName} · {presetSlug}" offer title into localized copy. */
function formatOfferTitle(title: string): string {
  const separator = " · ";
  const at = title.lastIndexOf(separator);
  if (at <= 0) return title;
  const assetName = title.slice(0, at).trim();
  const slug = title.slice(at + separator.length).trim();
  if (!(slug in OFFER_PRESET_KEYS)) return title;
  return `${assetName}${separator}${i18n.t(OFFER_PRESET_KEYS[slug as OfferPresetSlug])}`;
}

/** Whether the sentence needs no separate Loupist label. */
export const attentionNamesLoupist = (item: AttentionItem) => item.kind !== "checkDue" && item.kind !== "lineCrossed";

/** One sentence that names what waits: the Loupist and the connection, scheduled result or check. */
export function attentionWhat(item: AttentionRow, threads?: Threads, nowMs = Date.now(), singleLoupist = false) {
  const loupist = item.loupistName;
  switch (item.kind) {
    case "approval": {
      const connection = approvalConnection(item.title);
      const loupistSubject = subjectName(loupist, i18n.language);
      return connection ? t("attention.approval", { loupistSubject, connection }) : t("attention.approvalAny", { loupistSubject });
    }
    // The chat's title tells several waiting questions apart.
    case "question": {
      const loupistSubject = subjectName(loupist, i18n.language);
      const thread = threads?.[item.loupistId]?.find(entry => entry.id === item.chatId);
      const chat = item.taskKind ? scheduledTaskTitle(item.taskKind, item.title)
        : thread && item.title.trim() ? chatTitle({ ...thread, title: item.title }) : item.title.trim();
      return chat ? t("attention.question", { loupistSubject, chat }) : t("attention.questionAny", { loupistSubject });
    }
    case "savedKeyPermission": return t("attention.savedKeyPermission", { count: item.count ?? 1 });
    case "proposal": return t("attention.proposal", { title: item.title });
    case "taskPaused": return t("attention.taskPaused", { title: item.title });
    case "lineCrossed": return t("attention.lineCrossed", { name: item.title });
    case "offer": return t("attention.offer", { title: formatOfferTitle(item.title) });
    case "ask": {
      const question = item.title.trim();
      if (question) {
        return singleLoupist
          ? t("attention.askSingleTitle", { title: question })
          : t("attention.askWithTitle", { loupist, title: question });
      }
      const loupistSubject = subjectName(loupist, i18n.language);
      return t("attention.ask", { loupistSubject });
    }
    case "watchQuiet": return t("attention.watchQuiet", { title: item.title });
    case "watchLoud": return t("attention.watchLoud", { title: item.title });
    case "briefingConflict": return t("attention.conflict", { loupist });
    case "unreadResults": return singleLoupist
      ? t("attention.unreadResultsSingle", { count: item.count ?? 1, formattedCount: formatNumber(item.count ?? 1) })
      : t("attention.unreadResults", { loupist, count: item.count ?? 1, formattedCount: formatNumber(item.count ?? 1) });
    case "triggerFailing": return t("attention.triggerFailing", { title: item.title });
    case "triggerUpdate": return t("attention.triggerUpdate", { title: item.title });
    case "checkDue": {
      const due = item.dueDate ?? "";
      const late = due ? localDay(due) < new Date(nowMs).setHours(0, 0, 0, 0) : false;
      return t(late ? "attention.checkLate" : "attention.checkDue", { day: due ? dueDay(due, nowMs) : "", title: item.title });
    }
  }
}

/**
 * The sidebar's "Needs attention" group: approvals still pending, answers that
 * asked the user a question, unread scheduled results and Journal checks coming
 * due, across every Loupist. It is not rendered when nothing waits.
 */
export function NeedsAttention({ items, threads, loupistCount, onOpen, onDismiss, onMore }: {
  items: readonly AttentionItem[];
  threads?: Threads;
  /** Total Loupists in the workspace; when <= 1, single-Loupist copy omits "from {{loupist}}". */
  loupistCount?: number;
  onOpen: (item: AttentionItem) => void;
  onDismiss?: (item: AttentionItem) => void;
  /** "{n} more" opens the command palette on what needs attention. */
  onMore?: () => void;
}) {
  useTranslation(["app", "briefings"]);
  const listRef = useRef<HTMLUListElement>(null);
  const settled = useSettledAttention();
  const pending = items.filter((item) => !isAttentionDismissed(item, settled));
  if (!pending.length) return null;
  const shown = pending.slice(0, MAX_ROWS);
  // Most sentences name their Loupist; a check names its claim, and its Loupist only when there are several.
  const manyLoupists = new Set(pending.map((item) => item.loupistId).filter(Boolean)).size > 1;
  const singleLoupist = loupistCount !== undefined && loupistCount <= 1;
  const more = pending.length - shown.length;
  const dismissRow = (item: AttentionItem, index: number) => {
    const active = document.activeElement;
    const focusInside = active instanceof HTMLElement && Boolean(listRef.current?.contains(active));
    const willEmpty = shown.length <= 1;
    onDismiss?.(item);
    if (!focusInside) return;
    requestAnimationFrame(() => {
      const rows = listRef.current?.querySelectorAll<HTMLButtonElement>(".needs-attention-row");
      if (rows && rows.length > 0) {
        rows[Math.min(index, rows.length - 1)]?.focus();
      } else if (willEmpty) {
        document.querySelector<HTMLElement>('[data-sidebar="menu-button"]')?.focus();
      }
    });
  };
  return <SidebarGroup className="needs-attention">
    <SidebarGroupLabel>{t("shell.needsAttention")}</SidebarGroupLabel>
    <SidebarGroupContent>
      <ul ref={listRef}>
        {shown.map((item, index) => {
          const what = attentionWhat(item, threads, undefined, singleLoupist);
          const prefix = !attentionNamesLoupist(item) && manyLoupists;
          const question = item.kind === "ask" ? item.title.trim() : "";
          const meta = question
            ? (singleLoupist ? i18n.t("briefings:standing.ask") : `${item.loupistName} · ${i18n.t("briefings:standing.ask")}`)
            : null;
          return <li key={attentionItemKey(item)} className="needs-attention-item">
            <button type="button" className="needs-attention-row" data-kind={item.kind} title={attentionNamesLoupist(item) ? what : `${item.loupistName} · ${what}`} onClick={() => onOpen(item)}>
              <span className="needs-attention-dot" aria-hidden="true" />
              {question ? (
                <span className="needs-attention-body">
                  <span className="needs-attention-primary">{question}</span>
                  <span className="needs-attention-meta">{meta}</span>
                </span>
              ) : (
                <span className="needs-attention-text">{prefix ? <><strong>{item.loupistName}</strong> · </> : null}{what}</span>
              )}
            </button>
            {onDismiss && isDismissibleAttention(item) ? (
              <button
                type="button"
                className="needs-attention-dismiss"
                aria-label={t("attention.dismissItem", { label: what })}
                title={t("app.dismiss")}
                onClick={() => dismissRow(item, index)}
              >
                <XIcon aria-hidden="true" />
              </button>
            ) : null}
          </li>;
        })}
      </ul>
      {more > 0 ? (onMore
        ? <button type="button" className="needs-attention-more" onClick={onMore}>{t("attention.more", { count: more, formattedCount: formatNumber(more) })}</button>
        : <p className="needs-attention-more">{t("attention.more", { count: more, formattedCount: formatNumber(more) })}</p>) : null}
    </SidebarGroupContent>
  </SidebarGroup>;
}
