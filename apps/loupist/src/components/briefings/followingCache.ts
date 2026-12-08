/**
 * Per-bridge cache and bounded-concurrency row hydrator for Following.
 * Keeping the latest snapshot across tab unmounts eliminates the late pop-in of
 * canonical asset names, prices, and 3rd-line highlights when returning to Following.
 */
import type { AssetPage, AssetPricePoint, AssetRow, AssetStoredPrice } from "../../contracts/assets";
import type { LoupistBridge, ScheduledTaskListItem } from "../../types";
import { rememberAssetEntities } from "../assets/assetName";

export const ROW_READS = 4;
export const INITIAL_HYDRATE_LIMIT = 12;

const rowQueue: Array<() => void> = [];
let rowReads = 0;

/** At most four per-row reads at once across page and price-series hydration. */
export function enqueueRowRead<T>(work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const run = () => {
      rowReads += 1;
      void Promise.resolve()
        .then(work)
        .then(resolve, reject)
        .finally(() => {
          rowReads -= 1;
          rowQueue.shift()?.();
        });
    };
    if (rowReads < ROW_READS) run();
    else rowQueue.push(run);
  });
}

export type FollowingSnapshot = {
  assets: AssetRow[];
  prices: Map<string, AssetStoredPrice>;
  quoteState: "loading" | "loaded" | "failed";
  tasks: ScheduledTaskListItem[];
  tasksState: "loading" | "loaded" | "failed";
  pages: Record<string, AssetPage | "failed">;
  series: Record<string, AssetPricePoint[] | null>;
  hydratedIds: string[];
  updatedAtMs: number;
};

const snapshots = new WeakMap<LoupistBridge, Map<string, FollowingSnapshot>>();

export function readFollowingCache(bridge: LoupistBridge, loupistId: string): FollowingSnapshot | undefined {
  return snapshots.get(bridge)?.get(loupistId);
}

export function writeFollowingCache(
  bridge: LoupistBridge,
  loupistId: string,
  patch: Partial<FollowingSnapshot>,
): void {
  const byLoupist = snapshots.get(bridge) ?? new Map<string, FollowingSnapshot>();
  snapshots.set(bridge, byLoupist);
  const existing = byLoupist.get(loupistId);
  if (!existing && !patch.assets) return;
  const next: FollowingSnapshot = {
    assets: patch.assets ?? existing?.assets ?? [],
    prices: patch.prices ? new Map(patch.prices) : existing?.prices ?? new Map(),
    quoteState: patch.quoteState ?? existing?.quoteState ?? "loading",
    tasks: patch.tasks ?? existing?.tasks ?? [],
    tasksState: patch.tasksState ?? existing?.tasksState ?? "loading",
    pages: patch.pages ? { ...existing?.pages, ...patch.pages } : existing?.pages ?? {},
    series: patch.series ? { ...existing?.series, ...patch.series } : existing?.series ?? {},
    hydratedIds: patch.hydratedIds ?? existing?.hydratedIds ?? [],
    updatedAtMs: Date.now(),
  };
  byLoupist.set(loupistId, next);
}

/**
 * Hydrate stored `AssetPage` snapshots for a bounded slice of rows in parallel under `ROW_READS`,
 * registering resolved `entityId` links so left-list and right-drawer names match immediately.
 */
export async function hydrateAssetPages(
  bridge: LoupistBridge,
  loupistId: string,
  assetIds: readonly string[],
  isCurrent: () => boolean,
): Promise<Record<string, AssetPage | "failed">> {
  if (!assetIds.length) return {};
  const entries = await Promise.all(
    assetIds.map(async (assetId): Promise<[string, AssetPage | "failed" | undefined]> => {
      try {
        const view = await enqueueRowRead(() => isCurrent() ? bridge.assetPageGet({ loupistId, assetId, storedOnly: true }) : Promise.resolve(undefined));
        return [assetId, view];
      } catch {
        return [assetId, "failed"];
      }
    }),
  );
  if (!isCurrent()) return {};
  const pages: Record<string, AssetPage | "failed"> = {};
  const entityIds: Record<string, string | null> = {};
  for (const [assetId, view] of entries) {
    if (!view) continue;
    pages[assetId] = view;
    if (view !== "failed") {
      entityIds[assetId] = view.entityId ?? null;
    }
  }
  rememberAssetEntities(bridge, loupistId, entityIds);
  return pages;
}
