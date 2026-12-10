import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MAP_READ_NODES, readKnowledgeMap } from "../../knowledge/mapRead";
import type { LoupistBridge, KnowledgeLocation, WorldGraphView, WorldGraphQuery } from "../../types";
import { readWithWorldRetry } from "../../knowledge/readWithWorldRetry";
import type { KnowledgeCatalog, KnowledgeMap } from "../../contracts/knowledge";

/**
 * The World view's as-of date (`YYYY-MM-DD`), or undefined for today. Every World read under
 * the provider carries it, so the overview, search, conflict highlights and both inspectors
 * read one cutoff.
 */
export const WorldAsOfContext = createContext<string | undefined>(undefined);

function sameKnowledgeMap(a: KnowledgeMap, b: KnowledgeMap): boolean {
  if (a === b) return true;
  if (
    a.worldRevisionId !== b.worldRevisionId
    || a.generatedAtMs !== b.generatedAtMs
    || a.nodes.length !== b.nodes.length
    || a.edges.length !== b.edges.length
    || a.unmatchedWatchlist.length !== b.unmatchedWatchlist.length
  ) {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

export function useMapData(bridge: LoupistBridge, loupistId: string, refreshKey?: number, active = true, catalog?: KnowledgeCatalog) {
  const asOf = useContext(WorldAsOfContext);
  const world = catalog?.worlds[0];
  const recordId = world?.recordId;
  const catalogRevision = world?.revisionId;
  // Without a host version, each catalog response may include a change outside the World head.
  const contentVersion = catalog?.mapContentVersion || catalog;
  const [result, setResult] = useState<{ loupistId: string; recordId?: string; asOf?: string; map: KnowledgeMap; arrivedAt: number }>();
  const [error, setError] = useState(false);
  const [fetching, setFetching] = useState(true);
  const [retryKey, setRetryKey] = useState(0);
  const retry = useCallback(() => setRetryKey(n => n + 1), []);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setFetching(true);
    setError(false);
    // An as-of World is this view's own: other surfaces share today's read, never this one.
    const read = () => asOf ? bridge.knowledgeMap({ loupistId, maxNodes: MAP_READ_NODES, asOf }) : readKnowledgeMap(bridge, loupistId, { fresh: true });
    void readWithWorldRetry(read, () => !cancelled).then((map) => {
      if (cancelled) return;
      setResult(previous => {
        if (
          previous
          && previous.loupistId === loupistId
          && previous.recordId === recordId
          && previous.asOf === asOf
          && sameKnowledgeMap(previous.map, map)
        ) {
          return previous;
        }
        return { loupistId, recordId, asOf, map, arrivedAt: performance.now() };
      });
    }).catch(() => { if (!cancelled) setError(true); }).finally(() => { if (!cancelled) setFetching(false); });
    return () => { cancelled = true; };
  }, [bridge, loupistId, refreshKey, retryKey, active, recordId, catalogRevision, contentVersion, asOf]);
  const current = result?.loupistId === loupistId && result.recordId === recordId && result.asOf === asOf ? result : undefined;
  return { arrivedAt: current?.arrivedAt, map: current?.map, loading: fetching && !current, error, retry };
}

type WorldRead = Partial<Pick<WorldGraphQuery, "centerNodeId" | "centerClaimId" | "search" | "statuses" | "nodeLimit" | "edgeLimit" | "asOf">>;

/** Live first-page reads. A World page applies the results when its overview has caught up. */
export function useWorldReads(bridge: LoupistBridge, location: KnowledgeLocation, reads: WorldRead[], advance?: () => void) {
  const { loupistId, recordId, revisionId } = location;
  const asOf = useContext(WorldAsOfContext);
  const queryKey = JSON.stringify(asOf ? reads.map(read => ({ ...read, asOf })) : reads);
  const key = JSON.stringify([loupistId, recordId, queryKey, revisionId]);
  const [result, setResult] = useState<{ key: string; graphs: WorldGraphView[] }>();
  const [errorKey, setErrorKey] = useState<string>();
  const reload = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    const queries = JSON.parse(queryKey) as WorldRead[];
    if (!queries.length || !recordId || !revisionId) return;
    let active = true;
    let generation = 0;
    const read = async () => {
      const attempt = ++generation;
      const current = () => active && attempt === generation;
      setErrorKey(undefined);
      try {
        const graphs = await readWithWorldRetry(() => Promise.all(queries.map(query => bridge.knowledgeWorldQuery({
          loupistId, recordId, revisionId, search: "", kinds: [], relations: [], bindingRoles: [], statuses: [],
          byteLimit: 524288, nodeLimit: 100, edgeLimit: 100, ...query,
        }))), current);
        if (!current()) return;
        if (graphs.some(graph => graph.recordId !== recordId)) {
          setErrorKey(key);
        } else if (advance && graphs.some(graph => graph.revisionId !== revisionId)) {
          const next = graphs[0]?.revisionId;
          if (graphs.every(graph => graph.revisionId === next)) {
            setResult({ key: JSON.stringify([loupistId, recordId, queryKey, next]), graphs });
          }
          advance();
        } else {
          setResult({ key, graphs });
        }
      } catch {
        if (current()) setErrorKey(key);
      }
    };
    reload.current = read;
    void read();
    return () => { active = false; reload.current = async () => {}; };
  }, [bridge, loupistId, recordId, revisionId, key, queryKey, advance]);
  const retry = useCallback(() => reload.current(), []);
  return { graphs: result?.key === key && errorKey !== key ? result.graphs : undefined, error: errorKey === key, retry };
}

export function useMapDetail(bridge: LoupistBridge, location: KnowledgeLocation, selectedId?: string, kind: "node" | "claim" = "node", advance?: () => void) {
  const { graphs, error, retry } = useWorldReads(bridge, location, selectedId ? [
    kind === "node" ? { centerNodeId: selectedId } : { centerClaimId: selectedId },
  ] : [], advance);
  return { graph: graphs?.[0], error, retry };
}

/** Restore the inspector's scroll if loading a newly published revision shortened its contents. */
export function useInspectorScroll<T extends HTMLElement = HTMLElement>(id: string, ready: boolean) {
  const ref = useRef<T>(null);
  const scroll = useRef(0);
  useLayoutEffect(() => {
    scroll.current = 0;
    if (ref.current) ref.current.scrollTop = 0;
  }, [id]);
  useLayoutEffect(() => {
    if (ready && ref.current) ref.current.scrollTop = scroll.current;
  }, [id, ready]);
  return {
    ref,
    onScroll: () => {
      if (ready && ref.current) scroll.current = ref.current.scrollTop;
    },
  };
}
