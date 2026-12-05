import { useEffect, useRef, useState } from "react";
import type { KnowledgeLocation, LoupistBridge } from "../../types";
import { FiguresSection } from "../map/FiguresSection";
import { ClaimHistoryPanel } from "../map/MapClaimInspector";

/**
 * The asset's Figures card. The page opens Sources by record and the Map by
 * entity, so a passage opens its Source, and a claim's history opens here,
 * under the table, rather than leaving the page.
 */
export function AssetFigures({ bridge, loupistId, assetId, entityId, onOpenSource, onOpenMap, onStateChange, refreshKey }: {
  bridge: LoupistBridge;
  loupistId: string;
  assetId: string;
  entityId?: string;
  onOpenSource: (recordId: string, passage?: KnowledgeLocation) => void;
  onOpenMap: (entityId?: string) => void;
  onStateChange?: (state: "loading" | "empty" | "populated" | "error") => void;
  refreshKey?: number;
}) {
  const [historyOf, setHistoryOf] = useState<string>();
  const history = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const details = history.current?.querySelector("details");
    if (!details) return;
    details.open = true;
    details.scrollIntoView?.({ block: "nearest" });
  }, [historyOf]);
  const open = (location: KnowledgeLocation) => {
    if (location.surface === "source" && location.recordId) onOpenSource(location.recordId, location);
    else onOpenMap(entityId);
  };
  return <FiguresSection className="asset-card" level={2} hideWhenEmpty bridge={bridge} loupistId={loupistId} subject={{ assetId }} onOpen={open} onOpenHistory={setHistoryOf} onStateChange={onStateChange} refreshKey={refreshKey}>
    {historyOf ? <div ref={history}><ClaimHistoryPanel key={historyOf} bridge={bridge} location={{ loupistId, surface: "world" }} claimId={historyOf} onOpen={open} /></div> : null}
  </FiguresSection>;
}
