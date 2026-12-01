import i18n, { useTranslation } from "@/i18n";
import { scheduledTaskTitle } from "../briefings/scheduledPresentation";
import { chatTitle } from "../../app/chatTitle";
import { isEmptyChatThreadId } from "../../app/emptyChat";
import { formatDate } from "@/i18n/format";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { ChatThread, LoupistSummary, LoupistBridge } from "../../types";
import type { AttentionItem } from "../../contracts/attention";
import type { KnowledgeMapNode } from "../../contracts/knowledge";
import { nodeColorKey } from "../../knowledge/mapKinds";
import { entityLabel } from "../../knowledge/mapItems";
import { readKnowledgeMap } from "../../knowledge/mapRead";
import { attentionItemKey, attentionNamesLoupist, attentionWhat, isAttentionDismissed, useSettledAttention } from "./NeedsAttention";
import type { AssetRow } from "../../contracts/assets";
import { listingExchange } from "../assets/listingExchange";
import { useAssetPageOpener } from "../assets/assetOpener";
import { useAssetNames } from "../assets/assetName";
import { loupistOptionLabel } from "../../lib/loupistFolder";
import { tickerLabel } from "@/lib/market";

const t = i18n.getFixedT(null, "app");
/** Each group shows this many rows before "More from {group}". */
const ROWS_PER_GROUP = 4;
const RECENT_CHATS = 3;
/** Names, principles and briefings are read from at most this many Loupists, the active one first. */
export const SEARCH_LOUPISTS = 8;

export type PaletteGroup = "attention" | "bot" | "chats" | "following" | "map" | "principles" | "briefings" | "actions";
const GROUP_ORDER: readonly PaletteGroup[] = ["attention", "bot", "chats", "following", "map", "principles", "briefings", "actions"];

const groupLabel = (group: PaletteGroup) => group === "bot" ? t("thread.title") : t(`palette.groups.${group}`);

export type PaletteAction = { id: string; label: string; keys?: string; aliases?: readonly string[]; run: () => void };

type Row = { key: string; group: PaletteGroup; label: string; caption?: string; marker?: string; run: () => void };
type LoupistIndex = { nodes: KnowledgeMapNode[]; principles: { recordId: string; statement: string }[]; briefings: { runId: string; title: string; atMs: number }[] };
const EMPTY_INDEX: LoupistIndex = { nodes: [], principles: [], briefings: [] };
type Loaded = {
  byLoupist: Readonly<Record<string, LoupistIndex>>;
  followedByLoupist: Readonly<Record<string, AssetRow[]>>;
};
const EMPTY: Loaded = { byLoupist: {}, followedByLoupist: {} };

function patchLoupistIndex(
  current: Loaded,
  loupistId: string,
  patch: Partial<LoupistIndex>,
): Loaded {
  const existing = current.byLoupist[loupistId] ?? EMPTY_INDEX;
  return {
    ...current,
    byLoupist: {
      ...current.byLoupist,
      [loupistId]: { ...existing, ...patch },
    },
  };
}

/** The active Loupist, then the others in sidebar order; folders that cannot be opened are skipped. */
function searchOrder(loupists: readonly LoupistSummary[], selectedLoupistId: string | null) {
  return [...loupists].filter((loupist) => loupist.availability.status === "available")
    .sort((a, b) => Number(b.id === selectedLoupistId) - Number(a.id === selectedLoupistId))
    .slice(0, SEARCH_LOUPISTS);
}

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bridge: LoupistBridge;
  loupists: readonly LoupistSummary[];
  selectedLoupistId: string | null;
  threadsByLoupist: Readonly<Record<string, readonly ChatThread[] | undefined>>;
  attention: readonly AttentionItem[];
  actions: readonly PaletteAction[];
  /** Opened from the sidebar's "{n} more": show only what needs attention. */
  focusGroup?: PaletteGroup;
  onOpenAttention: (item: AttentionItem) => void;
  onOpenThread: (loupistId: string, threadId: string) => void;
  onOpenMapNode: (loupistId: string, node: KnowledgeMapNode) => void;
  onOpenPrinciple: (loupistId: string, recordId: string) => void;
  onOpenBriefing: (loupistId: string, runId: string) => void;
};

const matches = (query: string, ...fields: (string | undefined)[]) => !query || fields.some((field) => field?.toLowerCase().includes(query));
/**
 * A row found only through its Loupist's name needs a query of two characters or more:
 * one typed letter is in most names and would list every chat of that Loupist.
 */
const LOUPIST_NAME_QUERY = 2;
const matchesLoupist = (query: string, name: string) => [...query].length >= LOUPIST_NAME_QUERY && matches(query, name);

/**
 * The ⌘K palette (shell spec X7): one search across what needs attention,
 * chats, names in World, principles, briefings and app actions, over every
 * Loupist. Inside each group the active Loupist's results come first, then each
 * other Loupist's in sidebar order, captioned with its name; Enter runs the
 * highlighted row.
 */
export function CommandPalette({ open, onOpenChange, bridge, loupists, selectedLoupistId, threadsByLoupist, attention, actions, focusGroup,
  onOpenAttention, onOpenThread, onOpenMapNode, onOpenPrinciple, onOpenBriefing }: Props) {
  const { i18n: instance } = useTranslation("app");
  const openAsset = useAssetPageOpener();
  const settledAttention = useSettledAttention();
  // A followed asset is listed by the name its page shows (a Korean listing in Korean) and found by either name.
  const assetName = useAssetNames(bridge, selectedLoupistId ?? "", open && Boolean(selectedLoupistId));
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<PaletteGroup>>(new Set());
  const [active, setActive] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>(EMPTY);
  const listId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const composingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const pickedRef = useRef(false);

  if (open && !wasOpenRef.current) {
    pickedRef.current = false;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasOpenRef.current = open;

  useEffect(() => {
    if (!open) return;
    composingRef.current = false;
    setQuery("");
    setActive(0);
    setExpanded(new Set(focusGroup ? [focusGroup] : []));
  }, [open, focusGroup]);

  // Names, principles and briefings are read per Loupist when the palette opens; each group
  // reconciles independently as soon as its current-generation read settles (never dropped past 2s).
  const searchedKey = useMemo(() => searchOrder(loupists, selectedLoupistId).map((loupist) => loupist.id).join("\n"), [loupists, selectedLoupistId]);
  const selectedAvailable = useMemo(
    () => Boolean(selectedLoupistId && loupists.some((item) => item.id === selectedLoupistId && item.availability.status === "available")),
    [loupists, selectedLoupistId],
  );
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    // Followed assets are owner-scoped per Loupist; keep each owner's cache isolated so A never bleeds into B.
    if (selectedLoupistId && selectedAvailable) {
      const ownerId = selectedLoupistId;
      void Promise.resolve().then(() => bridge.assetsList({ loupistId: ownerId })).then((followed) => {
        if (!live) return;
        setLoaded((current) => ({
          ...current,
          followedByLoupist: { ...current.followedByLoupist, [ownerId]: followed },
        }));
      }, () => undefined);
    }
    for (const loupistId of searchedKey ? searchedKey.split("\n") : []) {
      void readKnowledgeMap(bridge, loupistId).then((map) => {
        if (!live || !map) return;
        const nodes = (map.nodes ?? []).filter((node) => node.kind === "entity" && !node.archived);
        setLoaded((current) => patchLoupistIndex(current, loupistId, { nodes }));
      }, () => undefined);
      void Promise.resolve().then(() => bridge.principleList({ loupistId })).then((principles) => {
        if (!live) return;
        const activePrinciples = principles
          .filter((item) => !item.archived)
          .map((item) => ({ recordId: item.recordId, statement: item.statement }));
        setLoaded((current) => patchLoupistIndex(current, loupistId, { principles: activePrinciples }));
      }, () => undefined);
      void Promise.resolve().then(() => bridge.inboxList({ loupistId, limit: 20 })).then((inbox) => {
        if (!live || !inbox) return;
        const briefings = (inbox.items ?? [])
          .filter((item) => item.kind === "briefing" && item.status === "succeeded")
          .map((item) => ({ runId: item.runId, title: item.title, atMs: item.finishedAtMs ?? item.startedAtMs }));
        setLoaded((current) => patchLoupistIndex(current, loupistId, { briefings }));
      }, () => undefined);
    }
    return () => { live = false; };
  }, [open, searchedKey, bridge, selectedLoupistId, selectedAvailable]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all: Row[] = [];
    const labels = new Map(loupists.map(loupist => [loupist.id, loupistOptionLabel(loupist, loupists)]));
    if (focusGroup === "chats") {
      const owner = loupists.find((item) => item.id === selectedLoupistId);
      if (owner) {
        const ownerLabel = labels.get(owner.id);
        const ownerChats = (threadsByLoupist[owner.id] ?? [])
          .filter((thread) => !thread.home && !isEmptyChatThreadId(thread.id))
          .filter((thread) => (q ? matches(q, chatTitle(thread)) : !thread.hide_from_recent))
          .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
        for (const thread of ownerChats) {
          const date = Date.parse(thread.updated_at);
          all.push({
            key: `chat:${owner.id}:${thread.id}`,
            group: "chats",
            label: chatTitle(thread),
            caption: [ownerLabel, Number.isFinite(date) ? formatDate(date, { year: undefined, month: "short", day: "numeric" }) : ""].filter(Boolean).join(" · "),
            run: () => onOpenThread(owner.id, thread.id),
          });
        }
      }
      return all;
    }
    for (const item of attention) {
      if (isAttentionDismissed(item, settledAttention)) continue;
      const label = labels.get(item.loupistId) ?? item.loupistName;
      const what = attentionWhat({ ...item, loupistName: label }, threadsByLoupist);
      if (matches(q, what) || matchesLoupist(q, label)) all.push({ key: `attention:${attentionItemKey(item)}`, group: "attention", label: what, caption: attentionNamesLoupist(item) ? undefined : label, run: () => onOpenAttention(item) });
    }
    if (focusGroup !== "attention") {
      const chats = loupists.flatMap((loupist) => (threadsByLoupist[loupist.id] ?? []).map((thread) => ({ thread, loupist, byTitle: matches(q, chatTitle(thread)) })))
        .filter(({ loupist, byTitle }) => byTitle || matchesLoupist(q, labels.get(loupist.id)!))
        // Chats found by their title first, then the active Loupist's, then the most recent.
        .sort((a, b) => Number(b.byTitle) - Number(a.byTitle) || Number(b.loupist.id === selectedLoupistId) - Number(a.loupist.id === selectedLoupistId) || Date.parse(b.thread.updated_at) - Date.parse(a.thread.updated_at));
      // Before typing it lists recent sessions as the sidebar does; a typed search also finds the ones kept out of it.
      for (const { thread, loupist } of q ? chats : chats.filter(({ thread }) => !thread.hide_from_recent).slice(0, RECENT_CHATS)) {
        const date = Date.parse(thread.updated_at);
        all.push({ key: `chat:${loupist.id}:${thread.id}`, group: thread.home ? "bot" : "chats", label: chatTitle(thread),
          caption: [labels.get(loupist.id), Number.isFinite(date) ? formatDate(date, { year: undefined, month: "short", day: "numeric" }) : ""].filter(Boolean).join(" · "),
          run: () => onOpenThread(loupist.id, thread.id) });
      }
      if (q && selectedLoupistId && selectedAvailable && openAsset) {
        const ownerId = selectedLoupistId;
        for (const asset of loaded.followedByLoupist[ownerId] ?? []) {
          // An asset followed by name alone has no ticker; every asset opens by its id.
          const ticker = asset.reference?.ticker?.trim() ?? "";
          const label = assetName({ name: asset.name, assetId: asset.assetId, symbol: ticker || undefined, market: asset.reference?.exchange });
          if (matches(q, label, asset.name, ticker)) all.push({ key: `following:${asset.assetId}`, group: "following", label,
            caption: ticker ? tickerLabel(ticker, listingExchange(asset.reference, instance.language).exchange) : undefined,
            run: () => openAsset({ loupistId: ownerId, assetId: asset.assetId, name: label }) });
        }
      }
      // Grouped by kind, then by Loupist: the active one first, each row captioned with its Loupist.
      for (const { id: loupistId } of q ? searchOrder(loupists, selectedLoupistId) : []) {
        const name = labels.get(loupistId)!;
        const index = loaded.byLoupist[loupistId];
        if (!index) continue;
        for (const node of index.nodes) {
          const label = entityLabel(node, instance.language);
          if (matches(q, label, node.label)) all.push({ key: `map:${loupistId}:${node.id}`, group: "map", label, marker: nodeColorKey(node), caption: name, run: () => onOpenMapNode(loupistId, node) });
        }
        for (const principle of index.principles) {
          if (matches(q, principle.statement)) all.push({ key: `principle:${loupistId}:${principle.recordId}`, group: "principles", label: principle.statement, caption: name, run: () => onOpenPrinciple(loupistId, principle.recordId) });
        }
        for (const briefing of index.briefings) {
          const date = formatDate(briefing.atMs, { year: undefined, month: "short", day: "numeric" });
          const title = scheduledTaskTitle("briefing", briefing.title);
          if (matches(q, title, date)) all.push({ key: `briefing:${loupistId}:${briefing.runId}`, group: "briefings", label: title, caption: `${name} · ${date}`, run: () => onOpenBriefing(loupistId, briefing.runId) });
        }
      }
      for (const action of actions) {
        if (matches(q, action.label, ...(action.aliases ?? []))) all.push({ key: `action:${action.id}`, group: "actions", label: action.label, caption: action.keys, run: action.run });
      }
    }
    return all;
  }, [query, attention, settledAttention, loupists, threadsByLoupist, selectedLoupistId, selectedAvailable, loaded, actions, focusGroup, instance.language, onOpenAttention, onOpenThread, onOpenMapNode, onOpenPrinciple, onOpenBriefing, openAsset, assetName]);

  // Visible rows per group, with a "More from {group}" row when cut.
  const sections = GROUP_ORDER.flatMap((group) => {
    const inGroup = rows.filter((row) => row.group === group);
    if (!inGroup.length) return [];
    // Actions are few and are what people open the palette for; they are never folded.
    const open = expanded.has(group) || group === "actions";
    const shown = open ? inGroup : inGroup.slice(0, ROWS_PER_GROUP);
    const more: Row | null = !open && inGroup.length > ROWS_PER_GROUP
      ? { key: `more:${group}`, group, label: t("palette.moreIn", { group: groupLabel(group) }), run: () => setExpanded((current) => new Set([...current, group])) }
      : null;
    return [{ group, rows: more ? [...shown, more] : shown }];
  });
  const flat = sections.flatMap((section) => section.rows);
  const current = Math.min(active, Math.max(0, flat.length - 1));

  const run = (row: Row) => {
    if (row.key.startsWith("more:")) { row.run(); return; }
    pickedRef.current = true;
    onOpenChange(false);
    row.run();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Let Korean/CJK IME commit or navigate candidates before the palette intercepts arrows or Enter.
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!flat.length) return;
      const next = (current + (event.key === "ArrowDown" ? 1 : -1) + flat.length) % flat.length;
      setActive(next);
      listRef.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = flat[current];
      if (row) run(row);
    }
  };

  let index = -1;
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      className="command-palette"
      showCloseButton={false}
      aria-describedby={undefined}
      onCloseAutoFocus={(event) => {
        const target = openerRef.current;
        openerRef.current = null;
        if (pickedRef.current) {
          pickedRef.current = false;
          return;
        }
        if (target?.isConnected && !target.closest("[inert], [aria-hidden='true']")) {
          event.preventDefault();
          target.focus({ preventScroll: true });
        }
      }}
    >
      <DialogTitle className="sr-only">{t("palette.title")}</DialogTitle>
      <input className="command-palette-input" type="search" autoFocus value={query} placeholder={t("palette.placeholder")} aria-label={t("palette.title")}
        role="combobox" aria-expanded={flat.length > 0} aria-controls={listId} aria-activedescendant={flat[current] ? `${listId}-${current}` : undefined}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        onChange={(event) => {
          setQuery(event.target.value); setActive(0);
          // New results start at the top, where the highlighted first row is.
          if (listRef.current) listRef.current.scrollTop = 0;
        }} onKeyDown={onKeyDown} />
      <ul ref={listRef} id={listId} className="command-palette-list" role="listbox" aria-label={t("palette.results")} hidden={!flat.length}>
        {sections.map((section) => <li key={section.group} role="presentation">
          <p className="command-palette-group" aria-hidden="true">{groupLabel(section.group)}</p>
          <ul role="group" aria-label={groupLabel(section.group)}>
            {section.rows.map((row) => {
              index += 1;
              const rowIndex = index;
              return <li key={row.key} id={`${listId}-${rowIndex}`} data-index={rowIndex} role="option" aria-selected={rowIndex === current}
                className="command-palette-row" data-palette-row={row.key} data-more={row.key.startsWith("more:") || undefined}
                onMouseEnter={() => setActive(rowIndex)} onMouseDown={(event) => event.preventDefault()} onClick={() => run(row)}>
                {row.marker ? <i className={`map-swatch is-${row.marker}`} aria-hidden="true" /> : null}
                <span className="command-palette-label">{row.label}</span>
                {row.caption ? <small>{row.caption}</small> : null}
              </li>;
            })}
          </ul>
        </li>)}
      </ul>
      {/* Outside the list, so a screen reader hears it as the search's outcome. */}
      <p className="command-palette-empty" role="status">{flat.length ? "" : t(focusGroup === "attention" && !query.trim() ? "palette.nothingWaiting" : "palette.empty")}</p>
    </DialogContent>
  </Dialog>;
}
