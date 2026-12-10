import { useEffect, useMemo, useRef, useState } from "react";
import type { KnowledgeMapEdge, KnowledgeMapNode } from "../../contracts/knowledge";
import { nodeRadius } from "../../knowledge/mapKinds";
import { isDrawnRelation } from "../../knowledge/mapItems";
import {
  computeLayoutPoints,
  type LayoutEdgeInput,
  type LayoutNodeInput,
  type LayoutWorkerRequest,
  type LayoutWorkerResponse,
  type MapPoint,
} from "./layoutCore";

export type { MapPoint };
export type PositionedNode = KnowledgeMapNode & MapPoint & { fx: number; fy: number };

/** Maximum retained historical node coordinates per Loupist (LRU). */
export const MAX_RETAINED_COORDS_PER_OWNER = 2000;

// Coordinates only, never canonical data. Bounded LRU caches survive route changes.
const layouts = new Map<string, Map<string, MapPoint>>();
const latest = new Map<string, Map<string, MapPoint>>();

const layoutKey = (loupistId: string, revision: string | null) =>
  JSON.stringify([loupistId, revision]);

function mergeBounded(
  existing: ReadonlyMap<string, MapPoint> | undefined,
  additions: ReadonlyMap<string, MapPoint>,
  cap = MAX_RETAINED_COORDS_PER_OWNER,
): Map<string, MapPoint> {
  const merged = new Map<string, MapPoint>(existing);
  for (const [id, point] of additions) {
    merged.delete(id);
    merged.set(id, point);
  }
  while (merged.size > cap) merged.delete(merged.keys().next().value!);
  return merged;
}

function selectPreviousEntries(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  previous: ReadonlyMap<string, MapPoint> | undefined,
): [string, MapPoint][] | null {
  if (!previous || previous.size === 0) return null;
  const needed = new Set<string>();
  for (const node of nodes) needed.add(node.id);
  for (const edge of edges) {
    if (needed.has(edge.source)) needed.add(edge.target);
    else if (needed.has(edge.target)) needed.add(edge.source);
  }
  const selected: [string, MapPoint][] = [];
  for (const id of needed) {
    const point = previous.get(id);
    if (point) selected.push([id, point]);
  }
  return selected.length ? selected : null;
}

function storePositions(loupistId: string, key: string, positions: Map<string, MapPoint>) {
  const nextRevision = mergeBounded(layouts.get(key), positions);
  layouts.delete(key);
  layouts.set(key, nextRevision);
  const nextOwner = mergeBounded(latest.get(loupistId), positions);
  latest.delete(loupistId);
  latest.set(loupistId, nextOwner);
  while (layouts.size > 12) layouts.delete(layouts.keys().next().value!);
  while (latest.size > 12) latest.delete(latest.keys().next().value!);
}

/** Test-only inspection helper for verifying bounded owner coordinate retention. */
export function retainedCoordinateCount(loupistId: string): number {
  return latest.get(loupistId)?.size ?? 0;
}
function toNodeInputs(nodes: readonly KnowledgeMapNode[]): LayoutNodeInput[] {
  return nodes.map((node) => ({ id: node.id, radius: nodeRadius(node) }));
}

function toEdgeInputs(edges: readonly KnowledgeMapEdge[]): LayoutEdgeInput[] {
  return edges.map((edge) => ({
    source: edge.source,
    target: edge.target,
    drawn: isDrawnRelation(edge),
  }));
}

function applyPoints(
  nodes: readonly KnowledgeMapNode[],
  positions: ReadonlyMap<string, MapPoint>,
): PositionedNode[] {
  const result: PositionedNode[] = [];
  for (const node of nodes) {
    const point = positions.get(node.id);
    if (point) result.push({ ...node, x: point.x, y: point.y, fx: point.x, fy: point.y });
  }
  return result;
}

function coversAll(
  nodes: readonly KnowledgeMapNode[],
  positions: ReadonlyMap<string, MapPoint> | undefined,
): positions is Map<string, MapPoint> {
  return !!positions && nodes.every((node) => positions.has(node.id));
}

/**
 * Synchronous frozen layout with single-pass O(N + E) adjacency seeding.
 * Used directly by compact views and as the graceful fallback when Web Workers are unavailable.
 */
export function frozenLayout(
  loupistId: string,
  revision: string | null,
  nodes: KnowledgeMapNode[],
  edges: KnowledgeMapEdge[],
): PositionedNode[] {
  if (!nodes.length) return [];
  const key = layoutKey(loupistId, revision);
  const cached = layouts.get(key);
  if (coversAll(nodes, cached)) return applyPoints(nodes, cached);
  const nodeInputs = toNodeInputs(nodes);
  const edgeInputs = toEdgeInputs(edges);
  const selected = selectPreviousEntries(nodeInputs, edgeInputs, cached ?? latest.get(loupistId));
  const positions = computeLayoutPoints(nodeInputs, edgeInputs, selected ? new Map(selected) : null);
  storePositions(loupistId, key, positions);
  return applyPoints(nodes, positions);
}

/**
 * Off-thread frozen layout backed by a dedicated module Web Worker:
 * - Instant synchronous return when every requested node is already cached.
 * - Runs one revision at a time in a worker, terminating stale in-flight jobs on supersede.
 * - Keeps previously painted positions visible smoothly until the worker returns.
 * - Falls back synchronously when `Worker` is unavailable (e.g. Node/Vitest).
 */
export function useFrozenLayout(
  loupistId: string,
  revision: string | null,
  nodes: KnowledgeMapNode[],
  edges: KnowledgeMapEdge[],
): PositionedNode[] {
  const key = layoutKey(loupistId, revision);
  const workerAvailable = typeof Worker !== "undefined";
  const [resolved, setResolved] = useState<{ key: string; positions: Map<string, MapPoint> } | null>(null);
  const lastPaintedRef = useRef<{ loupistId: string; nodes: PositionedNode[] } | null>(null);
  const jobRef = useRef<{ worker: Worker | null; busy: boolean; token: number }>({
    worker: null,
    busy: false,
    token: 0,
  });

  const cachedHit = useMemo(() => {
    if (!nodes.length) return new Map<string, MapPoint>();
    const cached = layouts.get(key);
    if (coversAll(nodes, cached)) return cached;
    if (resolved?.key === key && coversAll(nodes, resolved.positions)) return resolved.positions;
    return null;
  }, [key, nodes, resolved]);

  // Synchronous fallback when Web Worker is unavailable (Node/Vitest).
  const syncPositions = useMemo(() => {
    if (cachedHit || workerAvailable || !nodes.length) return null;
    const nodeInputs = toNodeInputs(nodes);
    const edgeInputs = toEdgeInputs(edges);
    const selected = selectPreviousEntries(nodeInputs, edgeInputs, layouts.get(key) ?? latest.get(loupistId));
    const computed = computeLayoutPoints(nodeInputs, edgeInputs, selected ? new Map(selected) : null);
    storePositions(loupistId, key, computed);
    return computed;
  }, [cachedHit, workerAvailable, loupistId, key, nodes, edges]);

  // Off-thread worker computation when a cache miss occurs in a Worker-capable host.
  useEffect(() => {
    if (!workerAvailable || cachedHit || !nodes.length) return;
    const job = jobRef.current;
    const token = ++job.token;
    const nodeInputs = toNodeInputs(nodes);
    const edgeInputs = toEdgeInputs(edges);
    const previousEntries = selectPreviousEntries(nodeInputs, edgeInputs, layouts.get(key) ?? latest.get(loupistId));

    // Supersede any in-flight worker computation immediately so stale ticks never queue up.
    if (job.worker && job.busy) {
      job.worker.terminate();
      job.worker = null;
      job.busy = false;
    }

    let worker = job.worker;
    if (!worker) {
      try {
        worker = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
        job.worker = worker;
      } catch {
        const computed = computeLayoutPoints(nodeInputs, edgeInputs, previousEntries ? new Map(previousEntries) : null);
        storePositions(loupistId, key, computed);
        setResolved({ key, positions: computed });
        return;
      }
    }

    const handleMessage = (event: MessageEvent<LayoutWorkerResponse>) => {
      if (event.data.token !== job.token) return;
      job.busy = false;
      const computed = new Map<string, MapPoint>(event.data.entries);
      storePositions(loupistId, key, computed);
      setResolved({ key, positions: computed });
    };

    const handleError = () => {
      if (token !== job.token) return;
      job.busy = false;
      job.worker?.terminate();
      job.worker = null;
      const computed = computeLayoutPoints(nodeInputs, edgeInputs, previousEntries ? new Map(previousEntries) : null);
      storePositions(loupistId, key, computed);
      setResolved({ key, positions: computed });
    };

    worker.onmessage = handleMessage;
    worker.onerror = handleError;
    job.busy = true;
    const request: LayoutWorkerRequest = {
      token,
      nodes: nodeInputs,
      edges: edgeInputs,
      previous: previousEntries,
    };
    worker.postMessage(request);

    return () => {
      // Cancel/supersede on next effect run or unmount.
      if (job.token === token && job.busy && job.worker) {
        job.worker.terminate();
        job.worker = null;
        job.busy = false;
      }
    };
  }, [workerAvailable, cachedHit, loupistId, key, nodes, edges]);

  useEffect(() => {
    const job = jobRef.current;
    return () => {
      job.token++;
      job.worker?.terminate();
      job.worker = null;
      job.busy = false;
    };
  }, []);

  const activePositions = cachedHit ?? syncPositions;

  const positioned = useMemo(() => {
    if (!nodes.length) return [];
    if (activePositions) return applyPoints(nodes, activePositions);
    // Keep previously painted positions visible smoothly while the worker computes the next revision.
    const fallback = layouts.get(key) ?? latest.get(loupistId);
    const partial = fallback ? applyPoints(nodes, fallback) : [];
    if (partial.length > 0) return partial;
    return lastPaintedRef.current?.loupistId === loupistId ? lastPaintedRef.current.nodes : [];
  }, [nodes, activePositions, key, loupistId]);

  useEffect(() => {
    if (!nodes.length) {
      if (lastPaintedRef.current?.loupistId === loupistId) lastPaintedRef.current = null;
    } else if (positioned.length > 0) {
      lastPaintedRef.current = { loupistId, nodes: positioned };
    }
  }, [loupistId, nodes.length, positioned]);

  return positioned;
}
