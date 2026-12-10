import { useCallback, useEffect, useMemo, useState } from "react";
import i18n from "@/i18n";
import type { GraphProcessingView, KnowledgeCatalog, LoupistBridge } from "../types";
import { worldProcessing } from "../knowledge/mapProcessing";
import { readWithWorldRetry } from "../knowledge/readWithWorldRetry";
import { errorMessage } from "../lib/errors";

export const ACTIVE_PROGRESS_POLL_MS = 2_500;
export const WAITING_PROGRESS_POLL_MS = 30_000;

type CatalogSnapshot = {
  loupistId: string;
  catalog: KnowledgeCatalog | null;
  error: string | null;
  world: GraphProcessingView | null;
};

/** The shell and the Map share a catalog and its pending-work refresh. */
export function useMapCatalog(bridge: LoupistBridge, loupistId: string | null, refreshKey = 0) {
  const [snapshot, setSnapshot] = useState<CatalogSnapshot | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [progressPollKey, setProgressPollKey] = useState(0);
  const cycle = useMemo(() => ({ bridge, loupistId, refreshKey, reloadKey, progressPollKey }),
    [bridge, loupistId, refreshKey, reloadKey, progressPollKey]);
  const [settledCycle, setSettledCycle] = useState<typeof cycle | null>(null);
  const reload = useCallback(() => setReloadKey(value => value + 1), []);

  useEffect(() => {
    if (!loupistId) return;
    const stopWorld = bridge.onWorldSchemaChanged(event => {
      if (event.loupistId === loupistId) reload();
    });
    const stopProvider = bridge.onProviderStatus?.(reload);
    return () => { stopWorld(); stopProvider?.(); };
  }, [bridge, loupistId, reload]);

  useEffect(() => {
    const { bridge, loupistId } = cycle;
    if (!loupistId) return;
    let live = true;
    const update = (fields: Partial<Omit<CatalogSnapshot, "loupistId">>) => {
      if (!live) return;
      setSnapshot(previous => {
        const prior = previous?.loupistId === loupistId ? previous : { loupistId, catalog: null, error: null, world: null };
        // Only deduplicate stamped catalogs; an unstamped poll during writer contention
        // cannot prove off-head state (e.g. watchlist) is unchanged, so keep a fresh
        // catalog reference for `useMapData` to check (guarded by `sameKnowledgeMap`).
        const nextCatalog = "catalog" in fields
          ? (prior.catalog && fields.catalog
              ? (fields.catalog.mapContentVersion
                  && JSON.stringify(prior.catalog) === JSON.stringify(fields.catalog)
                  ? prior.catalog
                  : fields.catalog === prior.catalog
                    ? { ...fields.catalog }
                    : fields.catalog)
              : fields.catalog ?? null)
          : prior.catalog;
        const nextWorld = "world" in fields
          ? (prior.world && fields.world && JSON.stringify(prior.world) === JSON.stringify(fields.world)
              ? prior.world
              : fields.world ?? null)
          : prior.world;
        const nextError = "error" in fields ? (fields.error ?? null) : prior.error;
        if (previous?.loupistId === loupistId
          && nextCatalog === prior.catalog
          && nextWorld === prior.world
          && nextError === prior.error) {
          return previous;
        }
        return { loupistId, catalog: nextCatalog, error: nextError, world: nextWorld };
      });
    };
    const catalogRead = readWithWorldRetry(() => bridge.knowledgeCatalog({ loupistId }), () => live).then(
      catalog => update(catalog.loupistId === loupistId ? { catalog, error: null } : { error: null }),
      cause => update({ error: errorMessage(cause, i18n.t("knowledge:map.catalogError")) }),
    );
    const settingsRead = readWithWorldRetry(() => bridge.knowledgeGraphSettingsGet({ loupistId }), () => live).then(world => update({ world }));
    void Promise.allSettled([catalogRead, settingsRead]).then(() => {
      if (live) setSettledCycle(cycle);
    });
    return () => { live = false; };
  }, [cycle]);

  const current = snapshot?.loupistId === loupistId ? snapshot : null;
  const catalog = current?.catalog ?? null;
  const world = current?.world ?? null;
  const readiness = world?.readiness ?? null;
  const processing = useMemo(() => worldProcessing(catalog, readiness), [catalog, readiness]);
  const intervalMs = processing.activity.kind === "building" ? ACTIVE_PROGRESS_POLL_MS : WAITING_PROGRESS_POLL_MS;
  useEffect(() => {
    // Once both reads settle, pending work can start another progress poll while visible.
    if (!processing.pending || settledCycle !== cycle) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = undefined;
      if (document.visibilityState === "hidden") return;
      timer = setTimeout(() => setProgressPollKey(value => value + 1), intervalMs);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        clearTimeout(timer);
        timer = undefined;
      } else if (timer === undefined) {
        setProgressPollKey(value => value + 1);
      }
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [processing.pending, intervalMs, cycle, settledCycle]);

  // A chosen World model that became unavailable can go back to Recommended
  // from where World says so.
  const backToRecommended = useCallback(() => {
    if (!loupistId || !world) return;
    void bridge.knowledgeGraphSettingsSet({ loupistId, settings: { ...world.settings, worldModelChoice: "recommended" } })
      .catch(() => undefined).finally(reload);
  }, [bridge, loupistId, world, reload]);
  const onUseRecommendedModel = world?.settings.worldModelChoice === "chosen" && world.readiness.status === "model_unavailable" ? backToRecommended : undefined;

  return { catalog, error: current?.error ?? null, processing, reload, refreshKey: refreshKey + reloadKey, libraryRefreshKey: refreshKey + reloadKey + progressPollKey, onUseRecommendedModel };
}

export type MapCatalog = ReturnType<typeof useMapCatalog>;
