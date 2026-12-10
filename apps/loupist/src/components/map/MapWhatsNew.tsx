import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDownIcon, FileTextIcon, TriangleAlertIcon, XIcon, PlayIcon } from "lucide-react";
import type { KnowledgeCatalog, KnowledgeMap, WorldGrowthSource } from "../../contracts/knowledge";
import type { LoupistBridge } from "../../types";
import { useTranslation } from "../../i18n";
import { formatDate, formatNumber, formatTime } from "../../i18n/format";
import { AppDateField } from "../ui/app-date-field";
import { Button } from "../ui/button";
import { compactOrigin, sourceOrigin, sourceTitle } from "../../knowledge/hostSource";
import { extensionKindLabel } from "../../knowledge/mapKinds";
import {
  groupByDay,
  partitionWhatsNew,
  sinceMs,
  useGrowthSince,
  whatsNewEntries,
  whatsNewLinkText,
  whatsNewRows,
  whatsNewTotals,
  type WhatsNewEntry,
  type WhatsNewRow,
  type WhatsNewScope,
  type WhatsNewSince,
  type WhatsNewSourceGroup,
} from "./whatsNew";

const shortDate = (ms: number) => formatDate(ms, { year: undefined, month: "short", day: "numeric" });
const DAY_MS = 86_400_000;
/** Window threshold and row estimate for virtualizing large change feeds. */
const VIRTUAL_WINDOW = 40;
const VIRTUAL_OVERSCAN = 6;
const VIRTUAL_ROW_PX = 52;
const VIRTUAL_DAY_PX = 36;
/** `YYYY-MM-DD` of a local day, for the native date input. */
const dateInputValue = (ms: number) => { const day = new Date(ms); return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`; };
const localDay = (value: string) => { const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value); return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime() : undefined; };

type VirtualItem =
  | { kind: "day"; key: string; dayMs: number; daysAgo: number }
  | { kind: "row"; key: string; row: WhatsNewRow }
  | { kind: "source"; key: string; group: WhatsNewSourceGroup; expanded: boolean; title: string }
  | { kind: "source-child"; key: string; groupId: string; row: WhatsNewRow };

function indexAtOffset(offsets: readonly number[], targetPx: number): number {
  const count = offsets.length - 1;
  if (count <= 0) return 0;
  if (targetPx <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1]! <= targetPx) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function mergeRenderSegments(
  windowStart: number,
  windowEnd: number,
  focusedIndex: number,
  totalCount: number,
): Array<[number, number]> {
  const segments: Array<[number, number]> = [[windowStart, windowEnd]];
  if (focusedIndex >= 0 && focusedIndex < totalCount) {
    const pinStart = Math.max(0, focusedIndex - 1);
    const pinEnd = Math.min(totalCount, focusedIndex + 2);
    segments.push([pinStart, pinEnd]);
  }
  segments.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of segments) {
    if (start >= end) continue;
    const last = merged.at(-1);
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}
/**
 * The diff of the Loupist's knowledge since a date: prioritized around followed
 * assets and their connected neighborhood, with an explicit toggle to inspect
 * all World changes cleanly.
 */
export function MapWhatsNew({ bridge, loupistId, map, onRevisionChange, lastSeenAtMs, nowMs, sources, initialScope, onOpenRow, onOpenSource, onReplay, onClose }: {
  bridge: LoupistBridge; loupistId: string; map: KnowledgeMap | undefined; lastSeenAtMs: number | undefined; nowMs: number;
  onRevisionChange?: () => void;
  sources?: KnowledgeCatalog["sources"];
  initialScope?: WhatsNewScope;
  onOpenSource?: (source: WorldGrowthSource) => void;
  onOpenRow: (row: WhatsNewRow) => void; onReplay: (sinceMs: number) => void; onClose: () => void;
}) {
  const { t, i18n } = useTranslation("knowledge");
  const [choice, setChoice] = useState<WhatsNewSince>(() => lastSeenAtMs === undefined ? { kind: "days", days: 7 } : { kind: "lastVisit" });
  const [digestScope, setDigestScope] = useState<WhatsNewScope>(initialScope ?? "followed");
  const since = sinceMs(choice, lastSeenAtMs, nowMs);
  const load = useGrowthSince(bridge, loupistId, since, !!map, map?.generatedAtMs, map?.worldRevisionId, onRevisionChange);
  const allRows = useMemo(() => whatsNewRows(load.events, map, i18n.language, since), [load.events, map, i18n.language, since]);
  const partitioned = useMemo(() => partitionWhatsNew(allRows, map), [allRows, map]);
  const activeScope: WhatsNewScope = partitioned.hasFollowed ? digestScope : "all";
  const rows = activeScope === "followed" ? partitioned.followed : allRows;
  const entries = useMemo(() => whatsNewEntries(rows, i18n.language), [rows, i18n.language]);
  const groups = useMemo(() => groupByDay(entries, nowMs), [entries, nowMs]);
  const [expandedSources, setExpandedSources] = useState<ReadonlySet<string>>(() => new Set());
  const savedSources = useMemo(() => new Map(sources?.map(record => [record.recordId, record.objects])), [sources]);
  const titleFor = useCallback((source: WorldGrowthSource) => {
    const saved = savedSources.get(source.recordId)?.find(item => item.id === source.sourceId);
    const origin = compactOrigin(saved && sourceOrigin(saved));
    return (saved && sourceTitle(saved).trim()) || source.title.trim()
      || origin.split(/[/\\]/).filter(Boolean).at(-1) || t("sourceWorkspace.sourceSaved");
  }, [savedSources, t]);
  const flatItems = useMemo<VirtualItem[]>(() => {
    const items: VirtualItem[] = [];
    for (const group of groups) {
      items.push({ kind: "day", key: `day:${group.dayMs}`, dayMs: group.dayMs, daysAgo: group.daysAgo });
      for (const entry of group.rows) {
        if (entry.kind === "source") {
          const expanded = expandedSources.has(entry.id);
          items.push({ kind: "source", key: entry.id, group: entry, expanded, title: titleFor(entry.source) });
          if (expanded) {
            for (const child of entry.rows) {
              items.push({ kind: "source-child", key: `${entry.id}:${child.id}`, groupId: entry.id, row: child });
            }
          }
        } else {
          items.push({ kind: "row", key: entry.id, row: entry });
        }
      }
    }
    return items;
  }, [groups, expandedSources, titleFor]);
  const virtualized = flatItems.length > VIRTUAL_WINDOW;
  const [scrollState, setScrollState] = useState({ scrollTop: 0, clientHeight: 0 });
  const [measureVersion, setMeasureVersion] = useState(0);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const measuredHeights = useRef<Map<string, number>>(new Map());
  const measuredWidth = useRef(0);
  const pendingToggleFocus = useRef<string | null>(null);
  const counts = whatsNewTotals(rows);
  const otherEntryCount = useMemo(
    () => (activeScope === "followed" && partitioned.other.length > 0 ? partitioned.other.length : 0),
    [activeScope, partitioned.other.length],
  );
  const from = since ?? allRows.at(-1)?.atMs ?? nowMs;
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const virtualListRef = useRef<HTMLUListElement>(null);
  const scrollFrame = useRef<number | null>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
    setScrollState(previous => previous.scrollTop === 0 ? previous : { ...previous, scrollTop: 0 });
    setFocusedKey(null);
  }, [activeScope, since]);
  useEffect(() => {
    measuredHeights.current.clear();
    setMeasureVersion(v => v + 1);
  }, [i18n.language]);
  useEffect(() => {
    const scroller = list.current;
    if (!scroller) return;
    const syncSize = () => {
      const width = scroller.clientWidth;
      const height = scroller.clientHeight;
      if (width > 0 && measuredWidth.current > 0 && Math.abs(width - measuredWidth.current) > 1) {
        measuredHeights.current.clear();
        setMeasureVersion(v => v + 1);
      }
      if (width > 0) measuredWidth.current = width;
      setScrollState(previous => previous.clientHeight === height ? previous : { ...previous, clientHeight: height });
    };
    syncSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncSize);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);
  useEffect(() => () => {
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
  }, []);
  const offsets = useMemo(() => {
    void measureVersion;
    const next = new Array<number>(flatItems.length + 1);
    next[0] = 0;
    for (let i = 0; i < flatItems.length; i += 1) {
      const item = flatItems[i]!;
      const estimate = item.kind === "day" ? VIRTUAL_DAY_PX : VIRTUAL_ROW_PX;
      next[i + 1] = next[i]! + (measuredHeights.current.get(item.key) ?? estimate);
    }
    return next;
  }, [flatItems, measureVersion]);
  const totalHeight = offsets[flatItems.length] ?? 0;
  const handleScroll = () => {
    if (!virtualized || scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      const scroller = list.current;
      if (!scroller) return;
      const nextTop = scroller.scrollTop;
      const nextHeight = scroller.clientHeight;
      setScrollState(previous => previous.scrollTop === nextTop && previous.clientHeight === nextHeight
        ? previous
        : { scrollTop: nextTop, clientHeight: nextHeight });
    });
  };
  const showAllChanges = () => {
    setDigestScope("all");
    heading.current?.focus({ preventScroll: true });
  };
  const toggleSource = (id: string) => {
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && activeEl.dataset.sourceToggle === id) {
      pendingToggleFocus.current = id;
    }
    setExpandedSources(previous => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const choices: { key: string; label: string; value: WhatsNewSince }[] = [
    ...(lastSeenAtMs === undefined ? [] : [{ key: "lastVisit", label: t("map.sinceLastVisit"), value: { kind: "lastVisit" } as const }]),
    { key: "7", label: t("map.since7"), value: { kind: "days", days: 7 } },
    { key: "30", label: t("map.since30"), value: { kind: "days", days: 30 } },
    { key: "date", label: t("map.sinceDate"), value: { kind: "date", dayMs: choice.kind === "date" ? choice.dayMs : new Date(nowMs - 30 * DAY_MS).setHours(0, 0, 0, 0) } },
  ];
  const active = (value: WhatsNewSince) => value.kind === choice.kind && (value.kind !== "days" || choice.kind !== "days" || value.days === choice.days);
  const displayedCount = (count: number) => count > 99 ? "99+" : formatNumber(count);
  const summaryParts = [
    counts.names ? t("map.newNames", { count: counts.names, formattedCount: displayedCount(counts.names) }) : "",
    counts.links ? t("map.newLinks", { count: counts.links, formattedCount: displayedCount(counts.links) }) : "",
    counts.conflicts ? t("map.newConflicts", { count: counts.conflicts, formattedCount: displayedCount(counts.conflicts) }) : "",
  ].filter(Boolean);
  const dayLabel = (group: { dayMs: number; daysAgo: number }) => group.daysAgo === 0 ? t("map.today") : group.daysAgo === 1 ? t("map.yesterday") : formatDate(group.dayMs, { year: undefined, month: "short", day: "numeric", weekday: "short" });
  const renderEntry = (row: WhatsNewEntry) => row.kind === "source"
    ? <WhatsNewGroup key={row.id} group={row} title={titleFor(row.source)} expanded={expandedSources.has(row.id)}
        onOpenSource={onOpenSource} onOpenRow={onOpenRow} titleFor={titleFor}
        onToggle={() => toggleSource(row.id)} />
    : <li key={row.id} data-growth-row={row.id}><WhatsNewRowButton row={row} onOpen={onOpenRow} origin={row.source ? titleFor(row.source) : row.origin} /></li>;

  const { clampedStart, clampedEnd } = useMemo(() => {
    if (!virtualized || !flatItems.length) return { clampedStart: 0, clampedEnd: flatItems.length };
    const firstVisible = indexAtOffset(offsets, scrollState.scrollTop);
    const start = Math.max(0, firstVisible - VIRTUAL_OVERSCAN);
    if (scrollState.clientHeight > 0) {
      const lastVisible = indexAtOffset(offsets, scrollState.scrollTop + scrollState.clientHeight);
      const end = Math.min(flatItems.length, Math.max(lastVisible + 1 + VIRTUAL_OVERSCAN, start + 1));
      return { clampedStart: start, clampedEnd: end };
    }
    return { clampedStart: start, clampedEnd: Math.min(flatItems.length, start + VIRTUAL_WINDOW) };
  }, [virtualized, flatItems.length, offsets, scrollState.scrollTop, scrollState.clientHeight]);

  const focusedIndex = useMemo(
    () => (virtualized && focusedKey ? flatItems.findIndex(item => item.key === focusedKey) : -1),
    [virtualized, focusedKey, flatItems],
  );
  const renderSegments = useMemo(
    () => (virtualized ? mergeRenderSegments(clampedStart, clampedEnd, focusedIndex, flatItems.length) : []),
    [virtualized, clampedStart, clampedEnd, focusedIndex, flatItems.length],
  );

  useLayoutEffect(() => {
    const pendingId = pendingToggleFocus.current;
    if (pendingId) {
      pendingToggleFocus.current = null;
      const activeEl = document.activeElement;
      if (!activeEl || activeEl === document.body) {
        const buttons = list.current?.querySelectorAll<HTMLButtonElement>("button[data-source-toggle]");
        const match = buttons ? Array.from(buttons).find(btn => btn.dataset.sourceToggle === pendingId) : undefined;
        match?.focus({ preventScroll: true });
      }
    }
    if (!virtualized || !virtualListRef.current) return;
    const measureChildren = () => {
      const ul = virtualListRef.current;
      if (!ul) return;
      let changed = false;
      for (const child of Array.from(ul.children)) {
        if (!(child instanceof HTMLElement)) continue;
        const key = child.dataset.virtualKey;
        if (!key) continue;
        const height = child.getBoundingClientRect().height || child.offsetHeight;
        if (height > 0) {
          const prev = measuredHeights.current.get(key);
          if (prev === undefined || Math.abs(prev - height) > 0.5) {
            measuredHeights.current.set(key, height);
            changed = true;
          }
        }
      }
      if (changed) setMeasureVersion(v => v + 1);
    };
    measureChildren();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureChildren);
    for (const child of Array.from(virtualListRef.current.children)) {
      if (child instanceof HTMLElement && child.dataset.virtualKey) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [virtualized, renderSegments, flatItems]);
  return <aside className="map-library map-whats-new" data-testid="map-library" role="dialog" aria-labelledby="map-whats-new-title" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <header><h2 id="map-whats-new-title" ref={heading} tabIndex={-1}>{t("map.whatsNew")}</h2><Button variant="ghost" size="icon-sm" aria-label={t("map.closeWhatsNew")} onClick={onClose}><XIcon /></Button></header>
    <div className="map-whats-new-controls">
      <div className="map-segmented" role="group" aria-label={t("map.whatsNewSince")}>
        {choices.map((item) => <button type="button" key={item.key} aria-pressed={active(item.value)} onClick={() => setChoice(item.value)}>{item.label}</button>)}
      </div>
      {choice.kind === "date" ? <AppDateField className="map-whats-new-date" aria-label={t("map.sinceDateLabel")} max={dateInputValue(nowMs)} value={dateInputValue(choice.dayMs)} onChange={(next) => { const dayMs = localDay(next); if (dayMs !== undefined) setChoice({ kind: "date", dayMs }); }} /> : null}
      {partitioned.hasFollowed ? <div className="map-segmented map-whats-new-scope" role="group" aria-label={t("map.whatsNewScope")}>
        <button type="button" data-whats-new-scope="followed" aria-pressed={activeScope === "followed"} onClick={() => setDigestScope("followed")}>{t("map.whatsNewFollowing")}</button>
        <button type="button" data-whats-new-scope="all" aria-pressed={activeScope === "all"} onClick={() => setDigestScope("all")}>{t("map.whatsNewAll")}</button>
      </div> : null}
      {load.status === "done" && rows.length ? <>
        {/* Each count keeps its noun (no-break spaces in the strings); a line breaks only after a "·". */}
        <p className="map-whats-new-summary gg-num">{[t("map.newFrom", { from: shortDate(from) }), ...summaryParts].join(" · ")}</p>
        <Button variant="ghost" size="sm" className="map-whats-new-replay" onClick={() => onReplay(from)}><PlayIcon aria-hidden="true" />{t("map.replayThese")}</Button>
      </> : null}
    </div>
    <div
      className="map-whats-new-list"
      ref={list}
      onScroll={handleScroll}
      onFocusCapture={(event) => {
        const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-virtual-key]") : null;
        setFocusedKey(target?.dataset.virtualKey ?? null);
      }}
      onBlurCapture={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
          setFocusedKey(null);
        }
      }}
      aria-busy={load.status === "loading" || load.refreshing}
    >
      {load.status === "loading" ? <div className="map-whats-new-skeleton" aria-hidden="true"><span /><span /><span /></div>
        : load.status === "failed" ? <div className="map-whats-new-state" role="alert"><p>{t("map.newError")}</p><Button variant="outline" size="sm" onClick={load.retry}>{t("map.retry")}</Button></div>
          : <>
              {!allRows.length ? (
                <p className="map-whats-new-state" role="status">
                  {load.refreshing ? t("map.newLoading") : load.hasMore ? t("map.newRecentEmpty") : t("map.newEmpty", { date: shortDate(from) })}
                </p>
              ) : !rows.length && activeScope === "followed" ? (
                <div className="map-whats-new-state" role="status">
                  <p>{load.refreshing ? t("map.newLoading") : load.hasMore ? t("map.newFollowedRecentEmpty") : t("map.newFollowedEmpty", { date: shortDate(from) })}</p>
                  {otherEntryCount > 0 ? <Button variant="outline" size="sm" data-whats-new-show-other onClick={showAllChanges}>
                    {t("map.newOtherChanges", { count: otherEntryCount, formattedCount: formatNumber(otherEntryCount) })}
                  </Button> : null}
                </div>
              ) : (
                <>
                  {virtualized ? (
                    <div className="map-whats-new-virtual" data-virtualized="true">
                      <ul ref={virtualListRef}>
                        {(() => {
                          const nodes: ReactNode[] = [];
                          let cursor = 0;
                          for (const [segStart, segEnd] of renderSegments) {
                            const gapPx = (offsets[segStart] ?? 0) - (offsets[cursor] ?? 0);
                            if (gapPx > 0) {
                              nodes.push(<li key={`spacer:${cursor}:${segStart}`} style={{ height: gapPx }} aria-hidden="true" role="presentation" />);
                            }
                            for (let index = segStart; index < segEnd; index += 1) {
                              const item = flatItems[index]!;
                              if (item.kind === "day") {
                                nodes.push(
                                  <li key={item.key} data-virtual-key={item.key} className="map-whats-new-day-item" role="presentation">
                                    <h3 id={`map-whats-new-day-${item.dayMs}`}>{dayLabel(item)}</h3>
                                  </li>,
                                );
                              } else if (item.kind === "source") {
                                nodes.push(
                                  <li key={item.key} data-virtual-key={item.key}>
                                    <WhatsNewGroupHeader group={item.group} title={item.title} expanded={item.expanded}
                                      onOpenSource={onOpenSource} onToggle={() => toggleSource(item.group.id)} />
                                  </li>,
                                );
                              } else if (item.kind === "source-child") {
                                nodes.push(
                                  <li key={item.key} data-virtual-key={item.key} className="map-whats-new-child-item" data-growth-row={item.row.id} data-source-group={item.groupId}>
                                    <WhatsNewRowButton row={item.row} onOpen={onOpenRow} origin={item.row.source ? titleFor(item.row.source) : item.row.origin} />
                                  </li>,
                                );
                              } else {
                                nodes.push(
                                  <li key={item.key} data-virtual-key={item.key} data-growth-row={item.row.id}>
                                    <WhatsNewRowButton row={item.row} onOpen={onOpenRow} origin={item.row.source ? titleFor(item.row.source) : item.row.origin} />
                                  </li>,
                                );
                              }
                            }
                            cursor = segEnd;
                          }
                          const tailPx = totalHeight - (offsets[cursor] ?? 0);
                          if (tailPx > 0) {
                            nodes.push(<li key={`spacer:${cursor}:${flatItems.length}`} style={{ height: tailPx }} aria-hidden="true" role="presentation" />);
                          }
                          return nodes;
                        })()}
                      </ul>
                    </div>
                  ) : (
                    groups.map((group) => <section key={group.dayMs} aria-labelledby={`map-whats-new-day-${group.dayMs}`}>
                      <h3 id={`map-whats-new-day-${group.dayMs}`}>{dayLabel(group)}</h3>
                      <ul>{group.rows.map(renderEntry)}</ul>
                    </section>)
                  )}
                  {otherEntryCount > 0 ? (
                    <div className="map-whats-new-footer">
                      <Button variant="ghost" size="sm" data-whats-new-show-other onClick={showAllChanges}>
                        {t("map.newOtherChanges", { count: otherEntryCount, formattedCount: formatNumber(otherEntryCount) })}
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
              {load.hasMore ? (
                <div className="map-whats-new-footer">
                  <span>{t("map.newOlderAvailable")}</span>
                  <Button variant="outline" size="sm" disabled={load.loadingMore} onClick={load.loadMore}>
                    {load.loadingMore ? t("map.newLoadingOlder") : t("map.newLoadOlder")}
                  </Button>
                </div>
              ) : null}
            </>}
    </div>
  </aside>;
}

function WhatsNewGroupHeader({ group, title, expanded, onToggle, onOpenSource, titleId, controlsId }: {
  group: WhatsNewSourceGroup; title: string; expanded: boolean; onToggle: () => void;
  onOpenSource?: (source: WorldGrowthSource) => void; titleId?: string; controlsId?: string;
}) {
  const { t } = useTranslation("knowledge");
  const parts = [
    group.names ? t("map.newSourceNames", { count: group.names, formattedCount: formatNumber(group.names) }) : "",
    group.facts ? t("map.newFactCount", { count: group.facts, formattedCount: formatNumber(group.facts) }) : "",
  ].filter(Boolean);
  return <div className="map-whats-new-group" data-growth-row={group.id}>
    <button type="button" className="map-whats-new-row" data-kind="source" onClick={() => onOpenSource?.(group.source)}>
      <span className="map-whats-new-glyph"><FileTextIcon size={14} aria-hidden="true" /></span>
      <span className="map-whats-new-text">
        <span className="map-whats-new-label" id={titleId}>{title}</span>
        {parts.length ? <small>{parts.join(" · ")}</small> : null}
      </span>
      <span className="map-whats-new-meta"><small className="gg-num">{formatTime(group.atMs)}</small></span>
    </button>
    <Button type="button" variant="ghost" size="icon-sm" data-source-toggle={group.id} aria-expanded={expanded} aria-controls={controlsId}
      aria-label={expanded ? t("map.hideSourceChanges") : t("map.showSourceChanges", { formattedCount: formatNumber(group.rows.length) })} onClick={onToggle}>
      <ChevronDownIcon aria-hidden="true" />
    </Button>
  </div>;
}

function WhatsNewGroup({ group, title, expanded, onToggle, onOpenSource, onOpenRow, titleFor }: {
  group: WhatsNewSourceGroup; title: string; expanded: boolean; onToggle: () => void;
  onOpenSource?: (source: WorldGrowthSource) => void; onOpenRow: (row: WhatsNewRow) => void; titleFor: (source: WorldGrowthSource) => string;
}) {
  const id = useId();
  const titleId = `${id}-title`;
  return <li>
    <WhatsNewGroupHeader group={group} title={title} expanded={expanded} onToggle={onToggle} onOpenSource={onOpenSource} titleId={titleId} controlsId={id} />
    <ul className="map-whats-new-children" id={id} aria-labelledby={titleId} hidden={!expanded}>
      {expanded ? group.rows.map(row => <li key={row.id} data-growth-row={row.id}>
        <WhatsNewRowButton row={row} onOpen={onOpenRow} origin={row.source ? titleFor(row.source) : row.origin} />
      </li>) : null}
    </ul>
  </li>;
}

function WhatsNewRowButton({ row, onOpen, origin }: { row: WhatsNewRow; onOpen: (row: WhatsNewRow) => void; origin?: string }) {
  const { t, i18n } = useTranslation("knowledge");
  const glyph = row.kind === "name" || row.kind === "fact" || row.kind === "ended" || row.kind === "reopened" ? <i className={`map-swatch is-${row.category ?? "other"}`} aria-hidden="true" />
    : row.kind === "relationship" ? <i className="map-swatch is-claim-line" aria-hidden="true" />
      : row.kind === "conflict" || row.kind === "disagree" ? <TriangleAlertIcon className="map-whats-new-warning" aria-hidden="true" />
        : row.kind === "superseded" ? <i className="map-swatch is-subject" aria-hidden="true" />
        : <i className={`map-swatch is-${row.kind}`} aria-hidden="true" />;
  const linkText = row.link ? whatsNewLinkText(row.link, t) : row.label;
  const text = row.kind === "ended" ? t("map.endedFact", { proposition: row.label })
    : row.kind === "reopened" ? t("map.reopenedFact", { proposition: row.label })
    : row.kind === "disagree" ? t("map.sourcesDisagree", { summary: row.label })
    : row.kind === "superseded" ? t("map.lensSuperseded", { page: row.page || row.label, section: row.section || row.label })
    : row.kind === "conflict" ? t("map.newConflict", { summary: linkText })
    : row.kind === "relationship" ? linkText
    : row.kind === "fact" && row.link ? t("map.newFacts", { count: row.count, formattedCount: formatNumber(row.count), name: row.link.a })
    : row.kind === "method" ? t("map.newMethod", { title: row.label })
      : row.kind === "principle" ? t("map.newPrinciple", { title: row.label })
        : row.kind === "subject" ? t("map.newSubject", { title: row.label })
          : row.kind === "idea" ? t("map.newIdea", { title: row.label }) : row.label;
  const kindLabel = row.kind === "name"
    ? extensionKindLabel(row.node?.kindLabels, i18n.language, t(`map.kind.${(row.category ?? "other") as "other"}`)) : undefined;
  const facts = kindLabel && row.facts
    ? t("map.newNameWithFacts", { kind: kindLabel, facts: t("map.newFactCount", { count: row.facts, formattedCount: formatNumber(row.facts) }) }) : undefined;
  return <button type="button" className="map-whats-new-row" data-kind={row.kind} aria-disabled={row.gone || undefined} title={row.gone ? t("map.goneFromMap") : undefined}
    onClick={() => { if (!row.gone) onOpen(row); }}>
    <span className="map-whats-new-glyph">{glyph}</span>
    <span className="map-whats-new-text">
      <span className="map-whats-new-label">{text}</span>
      {facts ? <small>{facts}</small> : null}
      {origin ? <small>{t("map.newFromSource", { title: origin })}</small> : null}
    </span>
    <span className="map-whats-new-meta">{kindLabel && !facts ? <small>{kindLabel}</small> : null}<small className="gg-num">{formatTime(row.atMs)}</small></span>
  </button>;
}
