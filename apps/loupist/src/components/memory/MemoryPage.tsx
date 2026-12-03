import i18n, { useTranslation } from "@/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeftIcon, SearchIcon, XIcon } from "lucide-react";
import type { ChatThread, LoupistSummary, LoupistBridge, KnowledgeCatalog, KnowledgeLocation, KnowledgePin, LensKind } from "../../types";
import type { GrowthEvent, LearningReview, MemoryUsage, Principle } from "../../contracts/knowledge";
import { useConfiguration } from "../../app/useConfiguration";
import { lensFailureText } from "./lensReads";
import { revealFocused } from "../../lib/revealFocused";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { PrincipleForm } from "../map/PrincipleForm";
import { StandingEntries } from "../chat/StandingEntries";
import type { PackImportView, PackSuggestionGroup } from "../../contracts/sharing";
import { sharingReleaseVisible } from "../../sharing/releaseVisibility";
import { ShareSheet } from "../sharing/ShareSheet";
import { PackSuggestions } from "../sharing/PackSuggestions";
import { SHARED_SECTION_ITEM, SharedPacks } from "../sharing/SharedPacks";
import { SourceWorkspace } from "../knowledge/SourceWorkspace";
import { History, HistoryNote, historyRows, sectionRows, type HistoryRow } from "./LensHistory";
import { GROUP_PREVIEW, LensList, shownGroups } from "./LensList";
import { LensReader } from "./LensReader";
import type { LensItem, SortOrder } from "./lensRows";
import { usePageFacts } from "./usePageFacts";
import "@/styles/memory-page.css";
import "@/styles/map.css";

const t = i18n.getFixedT(null, "knowledge");
export type MemorySegment = "pages" | "history";
const SEGMENTS: readonly MemorySegment[] = ["pages", "history"];
const LENS_SORTS: readonly SortOrder[] = ["recent", "name"];
/** A skeleton that flashes for a fast load reads as a flicker. */
const LOADING_DELAY_MS = 300;
/** History keeps this many of the newest growth events. The host pages oldest first. */
const HISTORY_EVENTS = 500;
const GROWTH_PAGE = 5000;
/** At most this many pages (200,000 events). A longer record is not treated as finished. */
const MAX_GROWTH_PAGES = 40;

/**
 * The newest growth events, still in the host's oldest-first order. One page is the
 * oldest slice, so this follows the existing cursor and retains only the tail.
 * A cancelled read, a cursor that does not advance, or a scan that hits the page
 * cap returns nothing: those events are not the latest.
 */
async function newestGrowthEvents(bridge: LoupistBridge, loupistId: string, live: () => boolean, keep = HISTORY_EVENTS): Promise<GrowthEvent[]> {
  let retained: GrowthEvent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_GROWTH_PAGES; page += 1) {
    if (!live()) return [];
    const result = await bridge.knowledgeGrowthEvents({ loupistId, limit: GROWTH_PAGE, ...(cursor ? { cursor } : {}) });
    if (!live()) return [];
    const next = result.nextCursor;
    if (!next) return retained.concat(result.events).slice(-keep);
    if (next === cursor || result.events.length === 0) return [];
    retained = retained.concat(result.events).slice(-keep);
    cursor = next;
  }
  return [];
}

/** Lens pages named by the newest create or revise events, at most `limit`. */
function latestTouchedLenses(events: readonly GrowthEvent[], limit = 20): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (let index = events.length - 1; index >= 0 && touched.length < limit; index -= 1) {
    const event = events[index]!;
    if ((event.kind !== "lens_revised" && event.kind !== "lens_created") || !event.recordId || seen.has(event.recordId)) continue;
    seen.add(event.recordId);
    touched.push(event.recordId);
  }
  return touched;
}

type Data = {
  paused: Set<string>;
  /** Active and removed principles. */
  principles: Principle[];
  catalog: KnowledgeCatalog;
  sectionHistory: HistoryRow[];
  usage: Map<string, MemoryUsage>;
  reviews: LearningReview[];
  events: GrowthEvent[];
  learnMethods: boolean | null;
  /** Shared Loupists added here and their pending suggestions (W19.4). */
  suggestions: PackSuggestionGroup[];
  imports: PackImportView[];
  indexConfigured: boolean;
};

type Props = {
  bridge: LoupistBridge;
  loupist: LoupistSummary;
  threads: readonly ChatThread[];
  /** A record to open in the reader, e.g. from a receipt segment. */
  initialItem?: string;
  onOpenChat: (threadId: string, messageId?: string) => void;
  onOpenMap: () => void;
  onChanged?: () => void;
  onOpenLink: (url: string) => void | Promise<void>;
  /** Opens a note, Source or World target linked from a method's evidence. */
  onOpenKnowledge: (location: KnowledgeLocation) => void;
  onAsk: (pin: KnowledgePin) => void;
};

/**
 * The Lens page: what the Loupist believes, how it works and what it has learned
 * (docs/knowledge/memory.md#the-loupists-lens). Every write is a typed intent that Rust validates.
 */
export function MemoryPage({ bridge, loupist, threads, initialItem, onOpenChat, onOpenMap, onChanged, onOpenLink, onOpenKnowledge, onAsk }: Props) {
  useTranslation(["knowledge", "onboarding"]);
  const loupistId = loupist.id;
  const [refresh, setRefresh] = useState(0);
  const [addingPrinciple, setAddingPrinciple] = useState(false);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState(false);
  const [resumeFailed, setResumeFailed] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [slow, setSlow] = useState(false);
  const [order, setOrder] = useState<SortOrder>("recent");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [removedNotice, setRemovedNotice] = useState<LensItem | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [segment, setSegment] = useState<MemorySegment | null>(null);
  const [selectedId, setSelectedId] = useState<string | undefined>(initialItem);
  // The first page shows on its own when Lens opens; only a page someone opened takes focus.
  const [chosen, setChosen] = useState(Boolean(initialItem));
  const [query, setQuery] = useState("");
  const [compactReader, setCompactReader] = useState(Boolean(initialItem));
  const [historyKey, setHistoryKey] = useState<string | undefined>();
  const config = useConfiguration(bridge, { kind: "project", loupistId });
  const [sourceLocation, setSourceLocation] = useState<KnowledgeLocation | null>(null);
  const [share, setShare] = useState<{ recordId?: string } | null>(null);
  const sharedRef = useRef<HTMLElement>(null);
  // Removal finishes after the user may have opened something else. Close only the item that was removed.
  const readerItemIdRef = useRef<string | undefined>(undefined);
  const noteRemoval = (removed: LensItem) => {
    setRemovedNotice(removed);
    if (readerItemIdRef.current === removed.id) setCompactReader(false);
  };
  const showSharing = sharingReleaseVisible();
  const changed = useCallback(() => { setRefresh(value => value + 1); onChanged?.(); }, [onChanged]);

  useEffect(() => {
    let live = true;
    setError(false);
    void Promise.all([
      bridge.principleList({ loupistId, includeArchived: true }),
      bridge.knowledgeCatalog({ loupistId }),
      bridge.knowledgeMemoryUsage({ loupistId }).catch(() => []),
      bridge.learningReviewList({ loupistId, limit: 50 }).catch(() => []),
      newestGrowthEvents(bridge, loupistId, () => live).catch(() => []),
      bridge.memoryLearningSettingsGet({ loupistId }).then(settings => settings.learnMethods).catch(() => null),
      bridge.packSuggestions({ loupistId }).catch(() => []),
      bridge.packList({ loupistId }).catch(() => []),
      bridge.githubAccount().then(account => account.indexConfigured).catch(() => false),
      bridge.knowledgeMemoryControls({ loupistId }),
    ]).then(async ([principles, catalog, usage, reviews, events, learnMethods, suggestions, imports, indexConfigured, controls]) => {
      if (!live) return;
      const touched = latestTouchedLenses(events);
      const pages = await Promise.all(touched.map(recordId => bridge.knowledgeLensRead({ loupistId, recordId }).catch(() => null)));
      if (!live) return;
      setData({
        paused: new Set(controls.paused),
        principles,
        catalog,
        sectionHistory: pages.flatMap(page => page ? sectionRows(page) : []),
        usage: new Map(usage.map(item => [item.recordId, item])),
        reviews, events, learnMethods, suggestions, imports, indexConfigured,
      });
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [bridge, loupistId, refresh]);

  useEffect(() => {
    if (data || error) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [data, error]);

  useEffect(() => bridge.onLearningReviewFinished(event => { if (event.loupistId === loupistId) setRefresh(value => value + 1); }), [bridge, loupistId]);

  const everything = useMemo<LensItem[]>(() => !data ? [] : [
    ...data.principles.map(principle => ({ kind: "principle" as const, id: principle.recordId, revisionId: principle.revisionId, title: principle.title ?? principle.statement, summary: principle.why ?? "",
      updatedAtMs: principle.updatedAtMs, paused: data.paused.has(principle.recordId), archived: principle.archived, principle })),
    ...data.catalog.lenses.filter(lens => lens.lensKind && lens.lensKind !== "principle").map(lens => ({
      kind: lens.lensKind as LensKind, id: lens.recordId, revisionId: lens.revisionId, title: lens.title, summary: lens.summary ?? "", updatedAtMs: lens.updatedAtMs,
      paused: data.paused.has(lens.recordId), archived: Boolean(lens.archived), learned: lens.learned,
    })),
  ], [data]);
  const items = useMemo(() => everything.filter(item => !item.archived), [everything]);
  const removed = useMemo(() => everything.filter(item => item.archived), [everything]);
  useEffect(() => {
    if (!data || segment) return;
    // A row the user opened before this ran keeps its place.
    if (!initialItem) setSelectedId(current => current ?? shownGroups(items, { order: "recent", searching: false, expanded: new Set() }).flatMap(group => group.rows)[0]?.id);
    // Lens opens on its pages; what the user follows lives on the Following page. A tab chosen before this ran stays.
    setSegment(current => current ?? "pages");
  }, [data, items, initialItem, segment]);
  // "About this shared Loupist" lands on the shared Loupists section.
  useEffect(() => {
    if (showSharing && initialItem === SHARED_SECTION_ITEM && segment === "pages") sharedRef.current?.scrollIntoView?.({ block: "start" });
  }, [showSharing, initialItem, segment, data]);
  const suggestions = showSharing && data ? <PackSuggestions bridge={bridge} loupistId={loupistId} groups={data.suggestions}
    onChanged={groups => { setData(current => current && { ...current, suggestions: groups }); changed(); }} /> : null;

  const terms = query.trim().toLowerCase();
  const [hits, setHits] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!terms) { setHits(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      void bridge.knowledgeLensSearch({ loupistId, query: query.trim() }).then(found => { if (live) setHits(new Set(found.map(hit => hit.recordId))); }).catch(() => { if (live) setHits(new Set()); });
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `terms` follows `query`.
  }, [bridge, loupistId, query]);
  const shown = items.filter(item => !terms || (item.principle
    ? `${item.title} ${item.principle.statement} ${item.summary}`.toLowerCase().includes(terms)
    : hits?.has(item.id)));
  const selected = shown.find(item => item.id === selectedId);
  const groups = shownGroups(shown, { order, searching: Boolean(terms), expanded, selectedId: selected?.id });
  // Rows on screen read their page; a principle arrives whole in the list.
  const facts = usePageFacts(bridge, loupistId, (segment ?? "pages") === "pages" ? groups.flatMap(group => group.rows).filter(item => !item.principle) : []);
  const remember = config.snapshot ? config.snapshot.effective.chat.use_memory && config.snapshot.effective.chat.update_memory : null;
  const paused = remember === false && data?.learnMethods === false;
  const resume = async () => {
    if (resuming) return;
    setResuming(true);
    setResumeFailed(false);
    const [configuration, learning] = await Promise.allSettled([
      config.update({ chat: { use_memory: true, update_memory: true } }, []),
      bridge.memoryLearningSettingsSet({ loupistId, learnMethods: true }),
    ]);
    setResumeFailed(configuration.status === "rejected" || !configuration.value || learning.status === "rejected");
    changed();
    setResuming(false);
  };

  const restore = async (item: LensItem) => {
    setRestoring(true); setRestoreError(null);
    try {
      await (item.principle ? bridge.principleArchive({ loupistId, recordId: item.id, archived: false }) : bridge.knowledgeLensArchive({ loupistId, recordId: item.id, archived: false }));
      setRemovedNotice(null);
      changed();
    } catch (cause) { setRestoreError(lensFailureText(cause, "change")); }
    finally { setRestoring(false); }
  };
  const toggleGroup = (id: string) => setExpanded(current => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next; });
  const searchPages = (value: string) => { setQuery(value); setHits(null); setChosen(false); setCompactReader(false); };
  const open = (id: string) => { setSelectedId(id); setChosen(true); setCompactReader(true); };
  const openKnowledge = (location: KnowledgeLocation) => {
    if (location.surface === "source") { setSourceLocation(location); return; }
    if (location.surface === "lens" && items.some(item => item.id === location.recordId)) {
      const target = items.find(item => item.id === location.recordId)!;
      setSegment("pages"); open(target.id); setSourceLocation(null); return;
    }
    onOpenKnowledge(location);
  };
  const current = segment ?? "pages";
  if (current === "pages") readerItemIdRef.current = selected?.id;
  const title = t("memoryPage.title", { name: loupist.name });
  if (sourceLocation && data) return <section className="memory-page memory-source-page" data-testid="memory-page" aria-label={title}>
    <header className="memory-page-header"><Button variant="ghost" size="sm" onClick={() => setSourceLocation(null)}><ArrowLeftIcon aria-hidden="true" />{t("memoryPage.backToMethod")}</Button><h1 className="sr-only">{title}</h1></header>
    <SourceWorkspace bridge={bridge} catalog={data.catalog} location={sourceLocation} readerOnly onOpen={openKnowledge} onPatch={setSourceLocation} onAsk={onAsk} onChanged={changed} onOpenLink={onOpenLink} />
  </section>;
  return <section className="memory-page" data-testid="memory-page" aria-label={title} data-segment={current} data-reader-open={compactReader && (current === "history" || Boolean(selected) && current === "pages") || undefined}>
    <header className="memory-page-header">
      <h1 className="sr-only">{title}</h1>
      {showSharing ? <Button variant="outline" size="sm" data-share-loupist onClick={() => setShare({})}>{i18n.t("sharing:share")}</Button> : null}
    </header>
    {showSharing ? <ShareSheet bridge={bridge} loupistId={loupistId} loupistName={loupist.name} scope={share?.recordId ? { kind: "item", recordId: share.recordId } : { kind: "loupist" }} open={share !== null} onOpenChange={open => { if (!open) setShare(null); }} /> : null}
    <div className="memory-page-subbar">
      <SegmentTabs value={current} onChange={value => { setSegment(value); setCompactReader(false); }} />
      {/* With nothing in the Lens there is nothing to search or sort; each group says how it fills. */}
      {current === "pages" && !(data && !items.length && !query) ? <div className="lens-page-find">
        {items.length && shownGroups(items, { order, searching: false, expanded: new Set() }).some(group => group.items.length > GROUP_PREVIEW) ? <SegmentedControl className="lens-page-sort" aria-label={t("lensPage.sort.label")} value={order} onValueChange={value => setOrder(value as SortOrder)}>
          {LENS_SORTS.map(value => <SegmentedControlItem key={value} value={value}>{t(`lensPage.sort.${value}`)}</SegmentedControlItem>)}
        </SegmentedControl> : null}
        <label className="memory-page-search">
          <SearchIcon aria-hidden="true" />
          <Input type="search" aria-label={t("memoryPage.search")} placeholder={t("memoryPage.search")} value={query} onChange={event => searchPages(event.target.value)} />
          {query ? <Button variant="ghost" size="icon-sm" aria-label={t("memoryPage.clearSearch")} onClick={() => searchPages("")}><XIcon /></Button> : null}
        </label>
      </div> : null}
    </div>
    {paused ? <div className="memory-page-paused" role="status"><span>{t("memoryPage.paused.banner")}</span><Button size="sm" variant="outline" disabled={resuming} onClick={() => void resume()}>{t("memoryPage.actions.resume")}</Button></div> : null}
    {resumeFailed ? <p className="memory-page-error" role="alert">{t("memoryPage.paused.resumeError")}</p> : null}
    {error ? <div className="memory-page-error" role="alert"><span>{t("memoryPage.error")}</span><Button size="sm" variant="outline" onClick={() => setRefresh(value => value + 1)}>{t("memoryPage.retry")}</Button></div> : null}
    {!data && !error && slow ? <div className="memory-page-loading" role="status" aria-label={t("memoryPage.loading")}><span /><span /><span /></div> : null}
    {removedNotice && current === "pages" ? <div className="lens-page-notice" role="status" data-lens-removed-notice>
      <span>{t("lensPage.removed.notice", { title: removedNotice.title })}</span>
      <Button size="sm" variant="outline" disabled={restoring} onClick={() => void restore(removedNotice)}>{t("lensPage.removed.undo")}</Button>
    </div> : null}
    {restoreError ? <p className="memory-page-error" role="alert">{restoreError}</p> : null}
    {data ? <div className="memory-page-body" data-segment={current} onFocus={revealFocused}>
      {current === "pages" ? <>
        <LensList groups={groups} removed={removed} selectedId={selected?.id} usage={data.usage} facts={facts} query={query} expanded={expanded} onToggleGroup={toggleGroup}
          onOpen={open} onClearSearch={() => searchPages("")} onRestore={item => void restore(item)} busy={restoring}
          lead={<p className="lens-page-lead">{t("lensPage.lead")}</p>} before={suggestions}
          adder={group => group.add !== "principle" ? null : addingPrinciple ? <PrincipleForm bridge={bridge} loupistId={loupistId} onCancel={() => setAddingPrinciple(false)}
            onSaved={saved => { setAddingPrinciple(false); open(saved.recordId); changed(); }} />
            : <Button variant="outline" size="sm" data-add-principle onClick={() => setAddingPrinciple(true)}>{t("memoryPage.principles.add")}</Button>}
          after={<>
            {!terms ? <section className="memory-page-group lens-standing-preferences" data-lens-group="standing-preferences" aria-label={t("memoryPage.standing.title")}>
              <div className="lens-group-head"><h2 className="memory-group-label">{t("memoryPage.standing.title")}</h2></div>
              <p className="lens-group-explain">{t("memoryPage.standing.explain", { name: loupist.name })}</p>
              <StandingEntries key={loupistId} bridge={bridge} loupistId={loupistId} onlyPreferences empty={t("memoryPage.standing.empty")} />
            </section> : null}
            {showSharing ? <SharedPacks ref={sharedRef} bridge={bridge} loupistId={loupistId} imports={data.imports} indexConfigured={data.indexConfigured}
              onChanged={imports => { setData(current => current && { ...current, imports }); changed(); }} /> : null}
          </>} />
        {terms && !selected && selectedId ? <div className="memory-reader" data-testid="memory-reader">
          <p className="memory-empty">{t("memoryPage.filteredReader")}</p>
        </div> : <LensReader item={selected} takeFocus={chosen} bridge={bridge} loupistId={loupistId} usage={data.usage} threads={threads} onOpenChat={onOpenChat} onChanged={changed} onRemoved={noteRemoval} onClose={() => setCompactReader(false)} backLabel={t("memoryPage.tabs.pages")} catalog={data.catalog} onOpenKnowledge={openKnowledge} onOpenPage={open} onAsk={onAsk}
          onShare={showSharing ? recordId => setShare({ recordId }) : undefined} onAboutShared={showSharing ? () => { setSegment("pages"); setCompactReader(false); requestAnimationFrame(() => sharedRef.current?.scrollIntoView?.({ block: "start" })); } : undefined} />}
      </> : null}
      {current === "history" ? (() => {
        // The newest row that names a principle or method opens by default, so the tab shows how something was learned.
        const rows = historyRows({ ...data, principles: data.principles.filter(principle => !principle.archived) }, threads);
        const row = rows.find(entry => entry.key === historyKey) ?? rows.find(entry => entry.itemId && items.some(item => item.id === entry.itemId)) ?? rows[0];
        const item = row?.itemId ? items.find(entry => entry.id === row.itemId) : undefined;
        readerItemIdRef.current = item?.id;
        return <>
          <History rows={rows} selectedKey={row?.key} onSelect={entry => { setHistoryKey(entry.key); setCompactReader(true); }} />
          {item ? <LensReader item={item} bridge={bridge} loupistId={loupistId} usage={data.usage} threads={threads} onOpenChat={onOpenChat} onChanged={changed} onRemoved={noteRemoval} onClose={() => setCompactReader(false)} backLabel={t("memoryPage.tabs.history")} catalog={data.catalog} onOpenKnowledge={openKnowledge} onOpenPage={id => { setSegment("pages"); open(id); }} onAsk={onAsk} />
            : row ? <HistoryNote row={row} onOpenMap={onOpenMap} onClose={() => setCompactReader(false)} /> : null}
        </>;
      })() : null}
    </div> : null}
  </section>;
}

function SegmentTabs({ value, onChange }: { value: MemorySegment; onChange: (value: MemorySegment) => void }) {
  const refs = useRef(new Map<MemorySegment, HTMLButtonElement>());
  const keyDown = (event: KeyboardEvent, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % SEGMENTS.length : event.key === "ArrowLeft" ? (index + SEGMENTS.length - 1) % SEGMENTS.length : event.key === "Home" ? 0 : event.key === "End" ? SEGMENTS.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    onChange(SEGMENTS[next]);
    refs.current.get(SEGMENTS[next])?.focus();
  };
  return <div className="memory-page-tabs" role="tablist" aria-label={t("memoryPage.sections")}>
    {SEGMENTS.map((segment, index) => <button key={segment} ref={element => { if (element) refs.current.set(segment, element); }} type="button" role="tab" aria-selected={segment === value} tabIndex={segment === value ? 0 : -1} onClick={() => onChange(segment)} onKeyDown={event => keyDown(event, index)}>
      {t(`memoryPage.tabs.${segment}`)}
    </button>)}
  </div>;
}
