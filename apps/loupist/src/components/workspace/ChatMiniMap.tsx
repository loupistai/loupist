import { CanvasBoundary } from "../map/CanvasBoundary";
import { lazy, Suspense, useMemo, useRef, useState } from "react";
import type { KnowledgeLocation } from "../../types";
import { useTranslation } from "../../i18n";
import { formatNumber } from "../../i18n/format";
import { Button } from "../ui/button";
import { frozenLayout } from "../map/layout";
import { isDrawnRelation } from "../../knowledge/mapItems";
import type { MapCanvasControls } from "../map/MapCanvas";
import { MapList } from "../map/MapList";
import { useChatMap } from "./ChatMapContext";
import { PanelSummary } from "./PanelSummary";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Spinner } from "../ui/spinner";
import "../../styles/map.css";
const MapCanvas = lazy(() => import("../map/MapCanvas"));

/** Above this many names the list is the first view: a canvas that full cannot be read in a panel. */
export const LEARNED_LIST_FROM = 60;

/**
 * The Learned tab: the names and links this conversation left in World. Its summary row
 * carries the count, the Map and List switch and "Open in World"; an empty tab offers
 * "Open World" under its text.
 */
export function ChatMiniMap({ onOpenFull }: { onOpenFull: (location: KnowledgeLocation) => void }) {
  const { t } = useTranslation("knowledge");
  const { t: panel } = useTranslation("chat");
  const state = useChatMap();
  const controls = useRef<MapCanvasControls | null>(null);
  const [chosenView, setChosenView] = useState<"map" | "list">();
  const map = state?.map;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the layout is keyed on the chat's identity, not the state object.
  const positions = useMemo(() => map && state ? frozenLayout(`chat:${state.loupistId}:${state.chatId}`, map.worldRevisionId, map.nodes, map.edges) : [], [map, state?.loupistId, state?.chatId]);
  if (!state) return null;
  const nameCount = map?.nodes.length ?? 0;
  const linkCount = map?.edges.filter(edge => edge.kind === "claim" && isDrawnRelation(edge)).length ?? 0;
  const stats = t("map.stats", { names: t("map.chatStatsNames", { count: nameCount, formattedCount: formatNumber(nameCount) }), links: t("map.statsLinks", { count: linkCount, formattedCount: formatNumber(linkCount) }) });
  const full = (selection?: KnowledgeLocation["selection"]) => onOpenFull({ loupistId: state.loupistId, surface: "world", selection });
  const view = chosenView ?? (nameCount > LEARNED_LIST_FROM ? "list" : "map");
  // With one name selected on the map, World opens on it.
  const [focal] = state.highlightIds.size === 1 ? [...state.highlightIds] : [];
  const saving = state.learningPending ? <><Spinner /> {panel("sidePanel.learned.saving")}</> : null;
  return <section className="chat-mini-map" aria-busy={state.loading}>
    {state.error ? <div className="map-error" role="alert">{t("map.error")}<Button variant="ghost" onClick={state.retry}>{t("map.retry")}</Button></div> : null}
    {state.loading && !map ? <div className="map-skeleton" role="status">{t("map.loading")}</div>
      : !nameCount || !map ? <div className="artifact-empty workspace-empty" data-testid="map-empty">
        <p>{saving ?? panel("sidePanel.learned.empty")}</p>
        <Button variant="outline" size="sm" onClick={() => full()}>{panel("sidePanel.learned.openWorld")}</Button>
      </div> : <>
        <PanelSummary busy={saving} actions={<>
          <SegmentedControl aria-label={panel("sidePanel.learned.view")} value={view} onValueChange={(next) => setChosenView(next === "list" ? "list" : "map")}>
            <SegmentedControlItem value="map">{panel("sidePanel.learned.map")}</SegmentedControlItem>
            <SegmentedControlItem value="list">{panel("sidePanel.learned.list")}</SegmentedControlItem>
          </SegmentedControl>
          <Button variant="ghost" size="sm" data-open-world onClick={() => full(focal ? { kind: "node", id: focal } : undefined)}>{panel("sidePanel.learned.openInWorld")}</Button>
        </>}><span data-testid="map-stats">{stats}</span></PanelSummary>
        <div className="chat-mini-map-body">
          {view === "list" ? <MapList nodes={map.nodes} edges={map.edges} onSelect={node => full({ kind: "node", id: node.id })} onClaim={id => full({ kind: "claim", id })} /> : <CanvasBoundary onError={() => setChosenView("list")}><Suspense fallback={<div className="map-skeleton" />}><MapCanvas compact={{ highlightIds: state.highlightIds, glowNodeIds: state.glowNodeIds, glowEdgeIds: state.glowEdgeIds, liveNodeIds: state.liveNodeIds }} nodes={positions} edges={map.edges} scopeKey={`chat:${state.loupistId}:${state.chatId}`} controls={controls} onSelect={node => state.select(new Set([node.id]))} onClear={() => state.select()} stats={stats} /></Suspense></CanvasBoundary>}
        </div>
      </>}
  </section>;
}
