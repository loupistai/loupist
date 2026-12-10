import { CanvasBoundary } from "./CanvasBoundary";
import { useConflictHighlights } from "./useConflictHighlights";
import { weeklyFollowedChangeCount, weeklyNameCount, worldStatusLine } from "./stats";
import { XIcon, ScanIcon } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { LoupistBridge, KnowledgeCatalog, KnowledgeLocation, KnowledgePin } from "../../types";
import type { KnowledgeMapNode, WorldGrowthSource } from "../../contracts/knowledge";
import { useTranslation } from "../../i18n";
import { formatDate, formatNumber } from "../../i18n/format";
import { lastSeenAt } from "../../app/loupistVisit";
import { Button } from "../ui/button";
import { MapToolbar, defaultFilters, filtersActive, type MapFilters } from "./MapToolbar";
import { MapSearch } from "./MapSearch";
import { MapClaimInspector } from "./MapClaimInspector";
import { MapInspector } from "./MapInspector";
import { MapInspectorPanel } from "./MapInspectorPanel";
import { isNewMethod, useLearningState } from "./learningState";
import { libraryState, requestLibrary, useLibraryRequests } from "./libraryState";
import { MapLibrary } from "./MapLibrary";
import { MapReader } from "./MapReader";
import { MapReplayBar } from "./MapReplayBar";
import { useMapExport } from "./MapExport";
import { replayStart, useMapReplay, useReplayVisible } from "./replay";
import { MapLegend } from "./MapLegend";
import { dismissMapHint, mapHintDismissed, recentFocal, rememberRecentFocal, rememberLegendOpen, storedLegendOpen } from "./mapVisit";
import { MapWhatsNew } from "./MapWhatsNew";
import { partitionWhatsNew, useGrowthSince, whatsNewEntries, whatsNewRows, type WhatsNewRow } from "./whatsNew";
import { followedNames, localSet, neighborOrder, type MapScope } from "./localView";
import { MapList } from "./MapList";
import { entityCategory, isMetricNode, nodeCategory } from "../../knowledge/mapKinds";
import { isBasePerspective, isLensNode, lensAppliedEntities, lensDisplayTitle } from "./lensReading";
import { claimDegree, entityLabel, isDrawnRelation, projectClaim } from "../../knowledge/mapItems";
import { waitingLabel, worldProcessing as deriveWorldProcessing, type WorldProcessing } from "../../knowledge/mapProcessing";
import { useFrozenLayout } from "./layout";
import { WorldAsOfContext, useMapData, useMapDetail } from "./useMapData";
import { WorldAsOfBanner } from "./MapAsOf";
import { formatAsOf } from "../../chat/asOf";
import type { MapCanvasControls } from "./MapCanvas";
import "../../styles/map.css";
const MapCanvas = lazy(() => import("./MapCanvas"));

export type MapViewProps = {
  initialAnchor?: string;
  bridge: LoupistBridge; catalog: KnowledgeCatalog; location: KnowledgeLocation; active?: boolean; refreshKey?: number; libraryRefreshKey?: number; worldProcessing?: WorldProcessing;
  onPatch: (location: KnowledgeLocation) => void; onOpen: (location: KnowledgeLocation) => void; onAsk: (pin: KnowledgePin, threadId?: string) => void;
  readerLocation?: KnowledgeLocation; onReaderPatch?: (location: KnowledgeLocation) => void; onBack?: () => void; onChanged?: () => void; onManageProcessing?: () => void; onManageProviders?: () => void; onOpenLink?: (url: string) => void | Promise<void>;
  /** Present while a chosen World model is unavailable: go back to Recommended. */
  onUseRecommendedModel?: () => void;
  onOpenChat?: (chatId: string, messageId?: string) => void; onAskInChat?: () => void; onAddSource?: () => void;
  /** "Tell Loupist this is wrong": the correction's text goes into a research session's composer, unsent. */
  onCorrectClaim?: (text: string) => void;
  /** "Explain the disagreement": a new topic Chat with the entity and its disputed relations, never sent. */
  onExplainDisagreement?: (pins: KnowledgePin[]) => void;
};
function relatedNodeId(reading: KnowledgeLocation, nodes: KnowledgeMapNode[]) {
  if (reading.surface === "note") {
    const journalId = reading.selection?.kind === "journal" ? reading.selection.journalId : reading.objectId;
    return journalId ? nodes.find(node => node.kind === "journal" && (node.id === journalId || node.recordId === journalId))?.id : undefined;
  }
  if (reading.surface === "source") return nodes.find(node => node.recordId && node.recordId === reading.recordId)?.id;
  return undefined;
}
function filterMapNodes(nodes: KnowledgeMapNode[], disputed: Set<string>, filters: MapFilters, openAnchor?: string) {
  return nodes.filter((node) => {
    if (node.id === openAnchor) return true;
    const kindOk = node.kind === "journal" || filters.kinds.includes(entityCategory(node.entityKind));
    return kindOk && (filters.metrics || !isMetricNode(node)) && (!filters.personal || node.watched) && (!filters.disputed || disputed.has(node.id));
  });
}
/** World, read as of the date chosen in its toolbar (none: today). A different Loupist starts on today. */
export function MapView(props: MapViewProps) {
  const loupistId = props.location.loupistId;
  const [chosen, setChosen] = useState<{ loupistId: string; date: string }>();
  const asOf = chosen?.loupistId === loupistId ? chosen.date : undefined;
  const onAsOf = (date: string | undefined) => setChosen(date ? { loupistId, date } : undefined);
  return <WorldAsOfContext.Provider value={asOf}><WorldView {...props} asOf={asOf} onAsOf={onAsOf} /></WorldAsOfContext.Provider>;
}

function WorldView({ initialAnchor, bridge, catalog, location: savedLocation, active = true, refreshKey, libraryRefreshKey = refreshKey, worldProcessing, onPatch, onOpen, onAsk, onAskInChat, onAddSource, readerLocation, onReaderPatch = onPatch, onBack, onChanged = () => {}, onManageProcessing, onManageProviders, onUseRecommendedModel, onOpenLink, onOpenChat, onExplainDisagreement, onCorrectClaim, asOf, onAsOf }: MapViewProps & { asOf?: string; onAsOf: (date: string | undefined) => void }) {
  const { t, i18n } = useTranslation("knowledge");
  const data = useMapData(bridge, savedLocation.loupistId, refreshKey, active, catalog);
  const location = { ...savedLocation, revisionId: data.map?.worldRevisionId ?? savedLocation.revisionId };
  const learning = useLearningState(bridge, location.loupistId);
  const learnedIds = useMemo(() => new Set(data.map?.nodes.filter(node => isNewMethod(node, learning.acknowledged)).map(node => node.id)), [data.map, learning.acknowledged]);
  const learningGlowIds = useMemo(() => {
    if (!active || !learning.glow || !data.map) return;
    const method = data.map.nodes.find(node => node.recordId === learning.glow?.recordId);
    if (method) return new Set(lensAppliedEntities(data.map.nodes, data.map.edges, method.id).map(node => node.id));
  }, [active, data.map, learning.glow]);
  const savedQuery = location.view?.search ?? "";
  const locationRef = useRef(location);
  locationRef.current = location;
  const onPatchRef = useRef(onPatch);
  onPatchRef.current = onPatch;
  const commitQuery = useCallback((search: string) => {
    const current = locationRef.current;
    if ((current.view?.search ?? "") === search) return;
    onPatchRef.current({ ...current, view: { ...current.view, search } });
  }, []);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(() => libraryState(bridge, location.loupistId).open || (!!readerLocation && !readerLocation.selection && !readerLocation.recordId));
  // The legend stays as the person last left it, in every Loupist. Before that it opens on a
  // first visit, except below the floating-legend width, where it would cover the Map.
  const [legendChoice, setLegendChoice] = useState(storedLegendOpen);
  const [showMapHint, setShowMapHint] = useState(() => !mapHintDismissed(location.loupistId));
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [visit, setVisit] = useState(() => ({ loupistId: location.loupistId, lastSeenAtMs: lastSeenAt(location.loupistId), nowMs: Date.now() }));
  const [focalChoice, setFocalChoice] = useState(initialAnchor);
  const [scopeChoice, setScopeChoice] = useState<MapScope>(initialAnchor ? "1" : "all");
  const [focalHistory, setFocalHistory] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);
  const [cursorId, setCursorId] = useState<string>();
  const [replayFrom, setReplayFrom] = useState<number>();
  const [pendingReplay, setPendingReplay] = useState(false);
  const viewRef = useRef<HTMLDivElement>(null);
  const [mapWidth, setMapWidth] = useState(() => window.innerWidth);
  const compactMap = mapWidth > 0 && mapWidth < 900;
  // The key strip is open until the user closes it, at every size.
  const legendOpen = legendChoice ?? true;
  useEffect(() => {
    setShowMapHint(!mapHintDismissed(location.loupistId));
    setVisit({ loupistId: location.loupistId, lastSeenAtMs: lastSeenAt(location.loupistId), nowMs: Date.now() });
    setFocalHistory([]); setPicking(false); setCursorId(undefined); setWhatsNewOpen(false); setReplayFrom(undefined);
  }, [location.loupistId]);
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const update = () => setMapWidth(view.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { libraryState(bridge, location.loupistId).open = libraryOpen; }, [bridge, location.loupistId, libraryOpen]);
  useLibraryRequests(bridge, location.loupistId, () => setLibraryOpen(true));
  const [overlayId, setOverlayId] = useState<string>();
  const reading = readerLocation && (readerLocation.recordId || readerLocation.selection) ? readerLocation : undefined;
  const [filters, setFilters] = useState(defaultFilters);
  useEffect(() => { if (location.view?.onlyDisputed !== undefined) setFilters(current => ({ ...current, disputed: !!location.view?.onlyDisputed })); }, [location.loupistId, location.view?.onlyDisputed, location.view?.highlightEntityIds]);
  const highlightIds = useMemo(() => location.view?.highlightEntityIds ? new Set(location.view.highlightEntityIds) : undefined, [location.view?.highlightEntityIds]);
  const [canvasFailed, setCanvasFailed] = useState(false);
  const [searchNodes, setSearchNodes] = useState<KnowledgeMapNode[]>([]);
  const controls = useRef<MapCanvasControls | null>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const list = location.view?.listMode || canvasFailed;
  const highlights = useConflictHighlights(bridge, location, data.map, data.retry);
  const baseMap = highlights.map;
  const selectedId = reading && baseMap ? relatedNodeId(reading, baseMap.nodes) : reading ? undefined : location.selection?.kind === "node" ? location.selection.id : undefined;
  const selectedClaimId = !reading && location.selection?.kind === "claim" ? location.selection.id : undefined;
  // An exact link or search can name an entity outside the bounded overview. Keep its
  // neighbourhood for the visit even after the user closes its details or selects a neighbour.
  const missingId = baseMap && [focalChoice, selectedId].find(id => id && !baseMap.nodes.some(node => node.id === id));
  const missingDetail = useMapDetail(bridge, location, missingId, "node", data.retry);
  const map = useMemo(() => {
    if (!baseMap || !missingId) return baseMap;
    const graph = missingDetail.graph;
    const extra = new Map<string, KnowledgeMapNode>();
    const result = searchNodes.find(node => node.id === missingId);
    if (result) extra.set(result.id, result);
    if (graph) for (const node of graph.nodes) {
      if (node.id === missingId || focalChoice === missingId) extra.set(node.id, {
        id: node.id, label: node.name, localNames: node.aliases, kind: "entity", entityKind: node.kind,
        degree: claimDegree(graph.edges, node.id), watched: false,
      });
    }
    if (!extra.size) return baseMap;
    for (const node of baseMap.nodes) if (extra.has(node.id)) extra.set(node.id, node);
    const nodes = [...baseMap.nodes.filter(node => !extra.has(node.id)).slice(0, 1000 - extra.size), ...extra.values()];
    const ids = new Set(nodes.map(node => node.id));
    const edges = new Map(baseMap.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target)).map(edge => [edge.id, edge]));
    for (const { claim } of graph?.edges ?? []) {
      for (const edge of projectClaim(claim)) if (ids.has(edge.source) && ids.has(edge.target)) edges.set(edge.id, edge);
    }
    return { ...baseMap, nodes, edges: [...edges.values()] };
  }, [baseMap, missingId, focalChoice, searchNodes, missingDetail.graph]);
  // The host seeds a standing Lens before the World has any drawable names.
  const worldNodes = useMemo(() => map?.nodes.filter(node => !isLensNode(node)) ?? [], [map]);
  const worldEdges = useMemo(() => map?.edges.filter(edge => edge.kind === "claim" || edge.kind === "fact" || edge.kind === "about") ?? [], [map]);
  const hasWorldNodes = worldNodes.length > 0;
  const overlay = map?.nodes.find(n => n.id === overlayId);
  const appliedEntities = useMemo(() => overlay && map ? lensAppliedEntities(map.nodes, map.edges, overlay.id) : [], [overlay, map]);
  const selected = map?.nodes.find((node) => node.id === selectedId);
  useEffect(() => {
    if (!showMapHint || (!selected && !selectedClaimId && !reading)) return;
    dismissMapHint(location.loupistId);
    setShowMapHint(false);
  }, [showMapHint, selected, selectedClaimId, reading, location.loupistId]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- filters reset when the Loupist changes; a later view patch does not reset them.
  useEffect(() => { setFilters({ ...defaultFilters(), disputed: !!location.view?.onlyDisputed }); setOverlayId(undefined); setSearchNodes([]); }, [location.loupistId]);
  const timelineStart = useMemo(() => replayFrom ?? replayStart(worldNodes, worldEdges, Date.now()), [worldNodes, worldEdges, replayFrom]);
  const replay = useMapReplay(timelineStart, location.loupistId);
  const focal = replay.active ? undefined : map?.nodes.find(node => node.id === focalChoice && node.kind === "entity");
  const focalId = focal?.id;
  const scope = focal ? scopeChoice : "all";
  const local = useMemo(() => map && focalId && scope !== "all" ? localSet(worldNodes, worldEdges, focalId, scope === "2" ? 2 : 1, undefined, highlightIds ?? []) : undefined, [map, worldNodes, worldEdges, focalId, scope, highlightIds]);
  const visible = useMemo(() => {
    const disputed = new Set(worldEdges.filter((e) => e.status === "disputed").flatMap((e) => [e.source, e.target]));
    return filterMapNodes(worldNodes.filter((node) => !local || local.ids.has(node.id)), disputed, filters, scope === "1" && focalId === selectedId ? focalId : undefined);
  }, [worldNodes, worldEdges, filters, local, scope, focalId, selectedId]);
  const shownIds = useMemo(() => new Set(visible.map((n) => n.id)), [visible]);
  const edges = useMemo(() => worldEdges.filter((e) => shownIds.has(e.source) && shownIds.has(e.target) && (!filters.disputed || e.status === "disputed")), [worldEdges, shownIds, filters.disputed]);
  const [recording, setRecording] = useState(false);
  const closeReplay = () => {
    replay.close();
    setReplayFrom(undefined);
    // Replay lives in "More"; focus returns there.
    toolbar.current?.querySelector<HTMLButtonElement>("[data-map-more]")?.focus();
  };
  useEffect(() => {
    if (!pendingReplay || replay.start !== replayFrom) return;
    setPendingReplay(false);
    replay.open();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `replay.open` runs once its start is ready.
  }, [pendingReplay, replay.start, replayFrom]);
  const replayed = useReplayVisible(visible, edges, replay.active ? replay.time : undefined);
  // Layout only the drawn ego subset (<= 150 nodes) when focused on 1-hop or 2-hop;
  // full overview layout runs off-thread in the layout Web Worker.
  const layoutNodes = useMemo(() => local ? worldNodes.filter((node) => local.ids.has(node.id)) : worldNodes, [local, worldNodes]);
  const layoutEdges = useMemo(() => local ? worldEdges.filter((edge) => local.ids.has(edge.source) && local.ids.has(edge.target)) : worldEdges, [local, worldEdges]);
  const positions = useFrozenLayout(location.loupistId, map?.worldRevisionId ?? null, map ? layoutNodes : [], map ? layoutEdges : []);
  const positioned = useMemo(() => positions.filter((n) => shownIds.has(n.id)), [positions, shownIds]);
  const changeFocal = (id: string) => {
    if (focalId && focalId !== id) setFocalHistory(history => [focalId, ...history.filter(item => item !== focalId)].slice(0, 10));
    if (replay.active) closeReplay();
    setFocalChoice(id);
    setScopeChoice("1");
    rememberRecentFocal(location.loupistId, id);
    setCursorId(undefined);
  };
  const setScope = (next: MapScope) => {
    if (!focal && next !== "all") return;
    if (next === "all") {
      setFocalChoice(undefined);
      setFocalHistory([]);
      setCursorId(undefined);
    }
    setScopeChoice(next);
  };
  /** What had focus when a name was chosen, so closing its inspector goes back there. */
  const selectionOpener = useRef<HTMLElement | null>(null);
  const selectOnly = (node: KnowledgeMapNode, committedSearch?: string) => {
    const opener = document.activeElement;
    if (opener instanceof HTMLElement && opener !== document.body && !opener.closest(".map-inspector")) selectionOpener.current = opener;
    setPicking(false); setCursorId(undefined);
    if (isLensNode(node) && node.recordId) {
      if (committedSearch !== undefined && committedSearch !== (location.view?.search ?? "")) commitQuery(committedSearch);
      onOpen({ loupistId: location.loupistId, surface: "lens", recordId: node.recordId });
      return;
    }
    if (isMetricNode(node)) setFilters(current => current.metrics ? current : { ...current, metrics: true });
    if (!map?.nodes.some(item => item.id === node.id)) setSearchNodes(current => [...current.filter(item => item.id !== node.id), node]);
    const nextView = committedSearch !== undefined ? { ...location.view, search: committedSearch } : location.view;
    onPatch({ ...location, ...(nextView !== undefined ? { view: nextView } : {}), selection: { kind: "node", id: node.id } });
    controls.current?.focus(node.id);
  };
  const select = (node: KnowledgeMapNode, fromSearch = false, committedSearch?: string) => {
    selectOnly(node, committedSearch);
    if (node.kind === "entity" && (picking || fromSearch || (local && !local.ids.has(node.id)))) {
      changeFocal(node.id);
      if (focalId === node.id && scope === "1") controls.current?.fit();
    }
  };
  const viewKey = `${focalId ?? ""}:${scope}`;
  // The line of the relationship chip the inspector points at.
  const [pointedEdge, setPointedEdge] = useState<string | undefined>();
  const fittedView = useRef(viewKey);
  useEffect(() => {
    if (fittedView.current === viewKey) return;
    fittedView.current = viewKey;
    const frame = requestAnimationFrame(() => controls.current?.fit());
    return () => cancelAnimationFrame(frame);
  }, [viewKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `focalChoice` re-reads the stored recent list after a choice.
  const recent = useMemo(() => recentFocal(location.loupistId), [location.loupistId, focalChoice]);
  const badge = useGrowthSince(bridge, location.loupistId, visit.lastSeenAtMs, active && !!data.map && visit.loupistId === location.loupistId && visit.lastSeenAtMs !== undefined, data.map?.generatedAtMs, data.map?.worldRevisionId, data.retry);
  const badgeCount = useMemo(() => {
    if (visit.lastSeenAtMs === undefined || badge.status !== "done") return 0;
    const allRows = whatsNewRows(badge.events, map, i18n.language, visit.lastSeenAtMs);
    const { hasFollowed: followedPresent, followed } = partitionWhatsNew(allRows, map);
    return whatsNewEntries(followedPresent ? followed : allRows, i18n.language).length;
  }, [visit.lastSeenAtMs, badge.status, badge.events, map, i18n.language]);
  const openWhatsNew = () => { setLibraryOpen(false); setWhatsNewOpen(true); };
  const closeWhatsNew = () => { setWhatsNewOpen(false); toolbar.current?.querySelector<HTMLButtonElement>("[data-map-whats-new]")?.focus(); };
  useEffect(() => {
    if (!location.view?.whatsNew) return;
    openWhatsNew();
    onPatch({ ...location, view: { ...location.view, whatsNew: undefined } });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- consumes the What's new request once; `onPatch` and `location` are read at that moment.
  }, [location.view?.whatsNew]);
  const narrowMap = () => (toolbar.current?.clientWidth ?? 0) > 0 && toolbar.current!.clientWidth <= 900;
  const openWhatsNewRow = (row: WhatsNewRow) => {
    if (narrowMap()) setWhatsNewOpen(false);
    // A value reported about one name opens that name, whose Key facts list it.
    if ((row.kind === "name" || row.kind === "fact") && row.node) { changeFocal(row.node.id); selectOnly(row.node); return; }
    // A new name a bounded overview left out opens from its id, as a link to it would.
    if (row.kind === "name" && row.nameId) { changeFocal(row.nameId); return; }
    if ((row.kind === "relationship" || row.kind === "fact" || row.kind === "conflict" || row.kind === "ended" || row.kind === "reopened" || row.kind === "disagree") && row.edge && row.claimId) {
      const ends = [row.edge.source, row.edge.target].map((id) => map?.nodes.find((node) => node.id === id)).filter((node): node is KnowledgeMapNode => Boolean(node));
      const anchor = ends.find((node) => !isMetricNode(node)) ?? ends[0];
      if (anchor) changeFocal(anchor.id);
      setPicking(false); setCursorId(undefined);
      onPatch({ ...location, selection: { kind: "claim", id: row.claimId } });
      return;
    }
    if (row.recordId) onOpen({ loupistId: location.loupistId, surface: "lens", recordId: row.recordId });
  };
  const openWhatsNewSource = (source: WorldGrowthSource) => {
    setWhatsNewOpen(false);
    if (!narrowMap()) requestLibrary(bridge, location.loupistId, "source");
    const record = catalog.sources.find(item => item.recordId === source.recordId);
    onOpen({
      loupistId: location.loupistId, surface: "source", recordId: source.recordId,
      revisionId: record?.revisionId ?? source.revisionId, objectId: source.sourceId,
      selection: { kind: "source", sourceId: source.sourceId },
    });
  };
  const replayThese = (from: number) => {
    setWhatsNewOpen(false);
    setReplayFrom(from);
    setPendingReplay(true);
  };
  const cursor = cursorId ? map?.nodes.find((node) => node.id === cursorId) : undefined;
  const cursorIds = useMemo(() => cursorId ? new Set([cursorId]) : undefined, [cursorId]);
  const stageKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || !focal || recording) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const order = neighborOrder(focal.id, positioned, edges);
      if (!order.length) return;
      event.preventDefault();
      const at = cursorId ? order.indexOf(cursorId) : -1;
      const next = order[at < 0 ? (event.key === "ArrowRight" ? 0 : order.length - 1) : (at + (event.key === "ArrowRight" ? 1 : -1) + order.length) % order.length]!;
      setCursorId(next);
      controls.current?.focus(next);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) { if (cursor) changeFocal(cursor.id); }
      else selectOnly(cursor ?? focal);
    } else if (event.key === "Backspace" && focalHistory.length) {
      event.preventDefault();
      const [previous, ...rest] = focalHistory;
      setFocalHistory(rest); setFocalChoice(previous); setScopeChoice("1"); setCursorId(undefined);
    } else if (event.key === "1" || event.key === "2" || event.key === "0") {
      event.preventDefault();
      setScope(event.key === "0" ? "all" : event.key);
    }
  };
  const clear = () => {
    onPatch({ ...location, selection: undefined });
    const opener = selectionOpener.current;
    selectionOpener.current = null;
    // A name opened from elsewhere (a link, the palette) has no opener on the Map: focus goes to its search.
    if (opener?.isConnected && !opener.closest("[inert]")) opener.focus();
    else toolbar.current?.querySelector<HTMLInputElement>("input")?.focus();
  };
  const shownNames = replayed.nodes.filter(node => node.kind === "entity");
  const boundedNames = !!map?.counts.entity.truncated;
  const entityTotal = map?.counts.entity.total ?? shownNames.length;
  const hasFollowed = useMemo(() => (map?.nodes ?? []).some(node => node.kind === "entity" && !node.archived && node.watched), [map]);
  const liveNowMs = useMemo(
    () => asOf ? visit.nowMs : Math.max(visit.nowMs, map?.generatedAtMs ?? 0, Date.now()),
    [asOf, map, visit.nowMs],
  );
  const weeklyFollowed = useMemo(
    () => map ? weeklyFollowedChangeCount(map.nodes, map.edges, liveNowMs, badge.status === "done" ? badge.events : undefined) : 0,
    [map, liveNowMs, badge.status, badge.events],
  );
  const weekly = map && !boundedNames ? weeklyNameCount(map.nodes.filter(node => node.kind === "entity"), liveNowMs, entityTotal) : 0;
  const stats = worldStatusLine(t, {
    shownNames: shownNames.length, totalNames: entityTotal, bounded: boundedNames,
    links: replayed.edges.filter(edge => edge.kind === "claim" && isDrawnRelation(edge)).length,
    disagreements: replayed.edges.filter(edge => edge.status === "disputed").length,
    weekly,
    weeklyFollowed,
    hasFollowed,
  });
  const showStats = !map || hasWorldNodes;
  const emptyLens = overlay && appliedEntities.length === 0 ? overlay : undefined;
  const processing = worldProcessing ?? deriveWorldProcessing(catalog, null);
  const activity = processing.activity;
  const readinessStatus = processing.readiness?.status;
  // Check global readiness recovery/quarantine BEFORE activity.kind (empty catalogs yield activity.kind === "idle").
  // Per-source stops (paused_budget, failed_before_mutation, paused) stay off the canvas and live in Library/Settings.
  const isQuarantined = readinessStatus === "reconciliation_required"
    || (activity.kind === "waiting" && (activity.reason === "reconciliation_required" || activity.reason === "reconcile_required"));
  const canvasProcessing: { status: React.ReactNode; action?: { label: string; run: () => void } } = readinessStatus === "recovering"
    ? { status: !replay.active || replay.playing ? <span className="map-updating"><i />{t("map.recoveringWorld")}</span> : null }
    : isQuarantined
      ? {
          status: <span>{t("sourceWorkspace.worldUpdateNeedsReview")}</span>,
          action: onManageProcessing ? { label: t("map.recoverWorld"), run: onManageProcessing } : undefined,
        }
      : activity.kind === "waiting"
        ? activity.reason === "no_account"
          ? {
              status: <span>{waitingLabel(activity)}</span>,
              action: onManageProviders ? { label: t("worldProcessingSettings.manageProviders"), run: onManageProviders } : undefined,
            }
          : activity.reason === "provider_disconnected" || activity.reason === "model_required" || activity.reason === "awaiting_provider" || activity.reason === "runtime_unavailable"
            ? {
                status: <span>{waitingLabel(activity)}</span>,
                action: (onManageProviders ?? onManageProcessing)
                  ? { label: t(activity.reason === "provider_disconnected" ? "worldProcessingSettings.reconnectProvider" : "sourceWorkspace.worldProcessingSettings"), run: (onManageProviders ?? onManageProcessing)! }
                  : undefined,
              }
            : activity.reason === "model_unavailable"
              ? {
                  status: <span>{waitingLabel(activity)}</span>,
                  action: onUseRecommendedModel ? { label: t("worldProcessingSettings.useTheRecommendedModel"), run: onUseRecommendedModel } : undefined,
                }
              : { status: null }
        : activity.kind === "building" && (!replay.active || replay.playing)
          ? { status: <span className="map-updating"><i />{t("map.updating")}</span> }
          : { status: null };
  const focalName = focal ? entityLabel(focal, i18n.language) : "";
  const scopeLabel = t(scope === "1" ? "map.scope1" : scope === "2" ? "map.scope2" : "map.scopeAll");
  const totalNames = map ? map.nodes.filter((node) => node.kind === "entity").length : 0;
  const localStats = local ? t(local.capped ? "map.boundedAround" : "map.localStats", { shown: formatNumber(local.shown), total: formatNumber(local.capped ? local.total : totalNames), name: focalName }) : undefined;
  const exportStats = local ? `${stats} · ${t("map.exportScope", { name: focalName, scope: scopeLabel })}` : stats;
  const mapExport = useMapExport({ bridge, loupistId: location.loupistId, controls, replay, stats: exportStats, onRecording: setRecording });
  const conflicts = replayed.edges.filter((edge) => edge.status === "disputed").length;
  const appliedInView = useMemo(() => appliedEntities.filter(node => shownIds.has(node.id)), [appliedEntities, shownIds]);
  const overlayHighlight = useMemo(() => appliedInView.length ? new Set(appliedInView.map(node => node.id)) : undefined, [appliedInView]);
  const selectRef = useRef(select);
  selectRef.current = select;
  const clearRef = useRef(clear);
  clearRef.current = clear;
  const onCanvasSelect = useCallback((node: KnowledgeMapNode) => selectRef.current(node), []);
  const onCanvasClear = useCallback(() => clearRef.current(), []);
  const onSearchSelect = useCallback((node: KnowledgeMapNode, search?: string) => selectRef.current(node, true, search), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Lens titles follow the interface language; `t` is the recompute trigger.
  const lensTitles = useMemo(() => Object.fromEntries((map?.nodes ?? []).filter(isLensNode).map(node => [node.id, lensDisplayTitle(node, catalog.lenses)])), [map, catalog.lenses, t]);
  const baseLensIds = useMemo(() => new Set((map?.nodes ?? []).filter(node => isBasePerspective(node, catalog.lenses)).map(node => node.id)), [map, catalog.lenses]);
  const appliedCounts = useMemo(() => Object.fromEntries((map?.nodes ?? []).filter(isLensNode).map(node => [node.id, map ? lensAppliedEntities(map.nodes, map.edges, node.id).length : 0])), [map]);
  const overlayTitle = overlay ? lensTitles[overlay.id] ?? overlay.label : "";
  const overlayOutsideScope = !!overlay && appliedEntities.length > 0 && appliedInView.length === 0;
  const noNeighbors = !!local && local.neighbors === 0 && !replay.active;
  // The coach mark yields to anything else the user opened or is reading, so notes never pile up on the canvas.
  const lensBanner = emptyLens ? <div className="map-lens-banner" role="status"><p>{t("map.overlayEmpty", { title: overlayTitle })}</p><Button variant="outline" onClick={onAskInChat} disabled={!onAskInChat}>{t("map.askInChat")}</Button><Button size="icon-sm" variant="ghost" aria-label={t("map.exitOverlay")} title={t("map.exitOverlay")} onClick={() => setOverlayId(undefined)}><XIcon /></Button></div> : null;
  return <div ref={viewRef} className={`map-view${recording ? " is-recording" : ""}`} data-testid="map-view" data-keyboard-focus={keyboardFocus} onPointerDownCapture={() => setKeyboardFocus(false)} onKeyDownCapture={() => setKeyboardFocus(true)} aria-busy={data.loading} onKeyDown={(e) => { if (e.key === "Escape") { if (picking) { e.preventDefault(); setPicking(false); } else if (cursorId) { e.preventDefault(); setCursorId(undefined); } else if (overlayId) { e.preventDefault(); setOverlayId(undefined); } else if (selected || selectedClaimId || reading) { e.preventDefault(); clear(); } else if (whatsNewOpen) { e.preventDefault(); closeWhatsNew(); } else if (libraryOpen) { e.preventDefault(); setLibraryOpen(false); } } }}>
    {mapExport.status}
    <div ref={toolbar}><MapToolbar disabled={recording} empty={!!map && !hasWorldNodes} replayActive={replay.active} onReplay={replay.active ? closeReplay : replay.open} exportActions={{ image: mapExport.image, video: mapExport.video, disabled: !!list || !hasWorldNodes || mapExport.busy }} lenses={(map?.nodes ?? []).filter(isLensNode)} appliedCounts={appliedCounts} lensTitles={lensTitles} baseLensIds={baseLensIds} overlayId={overlayId} onOverlay={setOverlayId} libraryOpen={libraryOpen} onLibrary={() => { setWhatsNewOpen(false); setLibraryOpen(!libraryOpen); }}
      local={map && hasWorldNodes ? { focal, followed: followedNames(map.nodes), recent: recent.filter((id) => id !== focalId).flatMap((id) => map.nodes.filter((node) => node.id === id)), onFocal: (node) => changeFocal(node.id), onPickOnMap: () => setPicking(true), scope, onScope: setScope } : undefined}
      whatsNew={asOf ? undefined : { count: badgeCount, open: whatsNewOpen, onToggle: () => { if (whatsNewOpen) closeWhatsNew(); else openWhatsNew(); } }}
      searchSlot={<MapSearch bridge={bridge} location={location} active={active} hasBaseMap={!!baseMap} worldNodes={worldNodes} savedQuery={savedQuery} disabled={recording || (!!map && !hasWorldNodes && !asOf)} onCommitQuery={commitQuery} onSelect={onSearchSelect} onRetryWorld={data.retry} />}
      filters={filters} onFilters={setFilters} onSelect={onSearchSelect} list={!!list} onList={() => onPatch({ ...location, view: { ...location.view, listMode: !list } })} replayDisabled={!!map && !hasWorldNodes} listDisabled={!!map && !hasWorldNodes} asOf={{ date: asOf, onChange: onAsOf }} /></div>
    {asOf && map ? <div className="map-hint-row" data-map-caption={compactMap || undefined}><WorldAsOfBanner date={asOf} report={map.asOfReport} /></div> : null}
    {lensBanner ? <div className="map-hint-row" data-map-caption={compactMap || undefined}>{lensBanner}</div> : null}
    <div inert={recording} className={`map-body${selected || selectedClaimId || reading ? " has-selection" : ""}`}>
      <div className="map-stage" tabIndex={focal && !list ? 0 : undefined} role={focal && !list ? "group" : undefined} aria-label={focal && !list ? t("map.stageLabel", { name: focalName }) : undefined} aria-keyshortcuts={focal && !list ? "ArrowLeft ArrowRight Enter Shift+Enter Backspace 1 2 0" : undefined} onKeyDown={stageKeys}>
        {focal && !list ? <p className="sr-only" aria-live="polite">{cursor ? `${entityLabel(cursor, i18n.language)} · ${t(`map.kind.${nodeCategory(cursor) as "other"}`)}` : ""}</p> : null}
        {highlights.error ? <div className="map-error" role="alert">{t("map.detailError")}<Button variant="ghost" onClick={highlights.retry}>{t("map.retry")}</Button></div> : null}
        {missingDetail.error && !selected ? <div className="map-error" role="alert">{t("map.detailError")}<Button variant="ghost" onClick={missingDetail.retry}>{t("map.retry")}</Button></div> : null}
        {data.error ? <div className="map-error" role="alert">{t("map.error")}<Button variant="ghost" onClick={data.retry}>{t("map.retry")}</Button></div> : null}
        <div className="map-status-stack">
          <div className="map-stats" data-testid="map-stats" role="status">
            {showStats && (data.loading && !map ? t("map.loading") : <>
              <span title={boundedNames || local?.capped ? t("map.searchForOthers") : undefined}>{localStats ?? stats}</span>
              {!localStats && weeklyFollowed > 0 && !boundedNames && weekly > 0 ? <span className="map-growth-secondary" title={t("map.weeklyTip")}>{t("map.weeklyNames", { count: weekly, formattedCount: formatNumber(weekly) })}</span> : null}
              {localStats && weeklyFollowed > 0 ? <span className="map-growth" title={t("map.weeklyFollowedTip")}>{t("map.weeklyFollowed", { count: weeklyFollowed, formattedCount: formatNumber(weeklyFollowed) })}</span>
                : localStats && !hasFollowed && weekly > 0 ? <span className="map-growth" title={t("map.weeklyTip")}>{t("map.weeklyNames", { count: weekly, formattedCount: formatNumber(weekly) })}</span> : null}
              {localStats && conflicts > 0 ? <span className="map-conflict-count" title={t("map.conflictTip")}>{t("map.disagreements", { count: conflicts, formattedCount: formatNumber(conflicts) })}</span> : null}
              {filtersActive(filters) ? <Button variant="link" onClick={() => { setFilters(defaultFilters()); setOverlayId(undefined); }}>{t("map.clearFilters")}</Button> : null}
            </>)}
            {canvasProcessing.status}
            {canvasProcessing.action ? <Button variant="link" onClick={canvasProcessing.action.run}>{canvasProcessing.action.label}</Button> : null}
          </div>
          {overlay && !emptyLens ? (
            <div className="map-overlay-pill" role="status" data-lens-applied={overlay.id}>
              <div className="map-overlay-head">
                <div className="map-overlay-copy">
                  <span className="map-overlay-title">{t("map.viewingThrough", { title: overlayTitle })}</span>
                  <small>{overlayOutsideScope ? t("map.overlayOutsideScope") : t("map.overlayLines")}</small>
                </div>
                <Button size="icon-sm" variant="ghost" className="map-overlay-close" aria-label={t("map.exitOverlay")} title={t("map.exitOverlay")} onClick={() => setOverlayId(undefined)}><XIcon /></Button>
              </div>
              {appliedEntities.length ? <div className="map-applied-names" aria-label={t("map.appliedNames")}>{appliedEntities.map(node => <button type="button" key={node.id} onClick={() => select(node)}>{entityLabel(node, i18n.language)}</button>)}</div> : null}
              {overlayOutsideScope ? <Button variant="link" className="map-overlay-scope-link" onClick={() => setScope("all")}>{t("map.showWholeMap")}</Button> : null}
            </div>
          ) : null}{picking ? <p className="map-pick-hint" role="status">{t("map.pickHint")}</p> : null}{noNeighbors && focal ? <div className="map-no-neighbors" role="status"><p>{t("map.noNeighbors", { name: focalName })}</p><Button variant="outline" size="sm" onClick={onAskInChat} disabled={!onAskInChat}>{t("map.askInChat")}</Button></div> : null}</div>
        {data.loading && !map ? <div className="map-skeleton" /> : map && !hasWorldNodes && asOf ? <div className="map-empty" data-testid="map-empty"><p>{t("asOf.empty", { date: formatAsOf(asOf, "long") })}</p></div> : map && !hasWorldNodes ? <div className="map-empty" data-testid="map-empty"><h2>{t("map.emptyTitle")}</h2><p>{t("map.emptyBody")}</p><div><Button onClick={onAskInChat} disabled={!onAskInChat}>{t("map.askInChat")}</Button>{onAddSource ? <Button variant="outline" onClick={onAddSource}>{t("map.addSource")}</Button> : null}</div></div> : map ? <>
          {list ? <MapList nodes={replayed.nodes} edges={replayed.edges} onSelect={select} onClaim={(id) => onPatch({ ...location, selection: { kind: "claim", id } })} /> : <CanvasBoundary onError={() => setCanvasFailed(true)}><Suspense fallback={<div className="map-skeleton" />}><MapCanvas active={active} learnedIds={learnedIds} learningGlowIds={learningGlowIds} replayAt={replay.active ? replay.time : undefined} key={location.loupistId} scopeKey={`${location.loupistId}:${map.worldRevisionId}:${viewKey}`} nodes={positioned} edges={edges} selectedId={selectedId} focalId={local ? focalId : undefined} overlayIds={overlayHighlight ?? highlightIds} highlightIds={highlightIds ?? cursorIds} emphasisEdgeId={pointedEdge} controls={controls} onSelect={onCanvasSelect} onClear={onCanvasClear} stats={stats} dataArrivedAt={data.arrivedAt} reserveLegend={!list} /></Suspense></CanvasBoundary>}
          {!visible.length ? <div className="map-empty" data-testid="map-empty"><p>{t("map.noFiltered")}</p><Button variant="outline" onClick={() => { setFilters(defaultFilters()); setOverlayId(undefined); }}>{t("map.clearFilters")}</Button></div> : null}
          {/* Fit sits on the canvas, at the end of the key strip. */}
          {!list ? <Button type="button" variant="outline" size="icon-sm" className="map-fit" data-map-fit aria-label={t("map.fitToView")} title={t("map.fitToView")} disabled={recording || (!!map && !hasWorldNodes)} onClick={() => controls.current?.fit()}><ScanIcon /></Button> : null}
          {!list ? <MapLegend open={legendOpen} lead={showMapHint} nodes={replayed.nodes} conflicts={conflicts > 0} lensLines={!!overlayHighlight} onOpenChange={(open) => { setLegendChoice(open); rememberLegendOpen(open); }} /> : null}
        </> : null}
      </div>
      {libraryOpen ? <MapLibrary key={`${location.loupistId}:library`} bridge={bridge} refreshKey={libraryRefreshKey} catalog={catalog} worldProcessing={processing} location={readerLocation ?? location} onOpen={next => { onOpen(next); if ((toolbar.current?.clientWidth ?? 0) > 0 && toolbar.current!.clientWidth <= 900) setLibraryOpen(false); }} onAsk={onAsk} onChanged={onChanged} onClose={() => setLibraryOpen(false)} onAddSource={onAddSource} onManageProcessing={onManageProcessing} onManageProviders={onManageProviders} /> : null}
      {whatsNewOpen && !asOf ? <MapWhatsNew key={`${location.loupistId}:whats-new`} bridge={bridge} loupistId={location.loupistId} map={map} onRevisionChange={data.retry} lastSeenAtMs={visit.lastSeenAtMs} nowMs={liveNowMs} sources={catalog.sources} onOpenRow={openWhatsNewRow} onOpenSource={openWhatsNewSource} onReplay={replayThese} onClose={closeWhatsNew} /> : null}
      {reading || selectedClaimId || (selected && map) ? (
        <MapInspectorPanel key={`${location.loupistId}:${reading?.surface ?? (selectedClaimId ? "claim" : "inspector")}`} mapWidth={mapWidth} leftOverlayOpen={libraryOpen || (whatsNewOpen && !asOf)}>
          {reading ? <MapReader bridge={bridge} catalog={catalog} worldProcessing={processing} location={reading} onOpen={onOpen} onPatch={onReaderPatch} onAsk={onAsk} onChanged={onChanged} onClose={clear} onBack={onBack} onOpenLink={onOpenLink} onManageProcessing={onManageProcessing} onManageProviders={onManageProviders} /> : selectedClaimId ? (
            <MapClaimInspector bridge={bridge} location={location} claimId={selectedClaimId} onClose={clear} onOpen={onOpen} onAsk={onAsk} onCorrect={onCorrectClaim} onRevisionChange={data.retry} />
          ) : selected && map ? (
            <MapInspector node={selected} onShowConnections={!focal && !replay.active && selected.kind === "entity" ? () => changeFocal(selected.id) : undefined} map={map} onChanged={onChanged} onOpenChat={onOpenChat} catalog={catalog} bridge={bridge} location={location} refreshProvidedGraph={missingDetail.retry} providedGraph={selected.id === missingId ? missingDetail.graph : undefined} onClose={() => { setPointedEdge(undefined); clear(); }} onSelect={select} onOpen={onOpen} onAsk={onAsk} onExplainDisagreement={onExplainDisagreement} onPointRelationship={setPointedEdge} onRevisionChange={data.retry} />
          ) : null}
        </MapInspectorPanel>
      ) : null}
    </div>
    {replay.active ? <MapReplayBar replay={{ ...replay, close: closeReplay }} disabled={recording} range={replayFrom !== undefined ? t("map.replayRange", { from: formatDate(replayFrom, { year: undefined, month: "short", day: "numeric" }) }) : undefined} /> : null}
  </div>;
}
