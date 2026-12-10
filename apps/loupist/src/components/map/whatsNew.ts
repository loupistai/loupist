import { useCallback, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { GrowthEvent, KnowledgeMap, KnowledgeMapEdge, KnowledgeMapNode, WorldGrowthSource } from "../../contracts/knowledge";
import type { LoupistBridge } from "../../types";
import { readWithWorldRetry } from "../../knowledge/readWithWorldRetry";
import { commandErrorCode } from "../../lib/errors";
import { relevantEvents } from "../../chat/morningMessage";
import { claimIdForEdge, entityLabel, isDrawnRelation, oneName } from "../../knowledge/mapItems";
import { nodeCategory } from "../../knowledge/mapKinds";
import { relationName } from "./relations";

const DAY_MS = 86_400_000;
/** A Source with more rows than this in the range shown is one expandable group. */
const SOURCE_GROUP_THRESHOLD = 3;
/** Page size for growth reads; capped at 4 full pages (20,000 events) per batch. */
export const GROWTH_PAGE_LIMIT = 5000;
export const MAX_GROWTH_BATCH_EVENTS = 20_000;
const MAX_GROWTH_BATCH_PAGES = 20;

/** What changed in the Loupist's knowledge, in the rows the What's new drawer lists. A `fact` is a value reported about one name. */
export type WhatsNewKind = "name" | "relationship" | "fact" | "conflict" | "ended" | "reopened" | "disagree" | "superseded" | "method" | "principle" | "subject" | "idea";
export type WhatsNewRow = {
  id: string;
  kind: WhatsNewKind;
  atMs: number;
  label: string;
  /** Category swatch for a name, or for the name a fact is about. */
  category?: string;
  node?: KnowledgeMapNode;
  edge?: KnowledgeMapEdge;
  claimId?: string;
  /** The World name a name row adds, which a bounded overview may leave out. */
  nameId?: string;
  recordId?: string;
  /** A superseded Lens section: the page title and the section heading. */
  page?: string;
  section?: string;
  publicationKey: string;
  source?: WorldGrowthSource;
  /** New facts folded into a new name's row in the same publication. */
  facts?: number;
  factSubjectIds?: string[];
  /** All World node IDs participating in a multi-party claim, for Following membership. */
  claimEndpointIds?: string[];
  /** Title of a Source retained in the same reply, for historical events. */
  origin?: string;
  /** A claim's names in the interface language and its relation, when they are on the Map. A value reported about one name has no `b`. */
  link?: { a: string; b?: string; relation?: string };
  /** Identical changes this row stands for: the same kind, ends, relation and Source in one publication. */
  count: number;
  /** Archived or withdrawn since: the row stays but opens nothing. */
  gone: boolean;
};

/** A changed claim in words: "A → B (relation)", or "A (relation)" for a value reported about one name. */
export function whatsNewLinkText(link: NonNullable<WhatsNewRow["link"]>, t: TFunction<"knowledge">) {
  const relation = link.relation ? relationName(link.relation, t) : undefined;
  if (link.b === undefined) return relation ? t("map.newLinkOne", { a: link.a, relation }) : link.a;
  return relation ? t("map.newLink", { a: link.a, b: link.b, relation }) : t("map.newLinkPlain", { a: link.a, b: link.b });
}

/** Since-choices offered in the drawer. `lastVisit` exists only after a counted visit. */
export type WhatsNewSince = { kind: "lastVisit" } | { kind: "days"; days: 7 | 30 } | { kind: "date"; dayMs: number };

export function sinceMs(choice: WhatsNewSince, lastSeenAtMs: number | undefined, nowMs: number) {
  if (choice.kind === "lastVisit") return lastSeenAtMs;
  if (choice.kind === "days") return nowMs - choice.days * DAY_MS;
  return choice.dayMs;
}

function lensKind(event: GrowthEvent, node: KnowledgeMapNode | undefined): "method" | "principle" | "subject" | "idea" | undefined {
  if (node?.kind === "lens_method") return "method";
  if (node?.kind === "lens_principle") return "principle";
  if (node?.kind === "lens_subject") return "subject";
  if (node?.kind === "lens_idea") return "idea";
  if (node) return undefined;
  // Unlinked Lens entries may be missing from a bounded Map; the event origin still tells them apart.
  if (typeof event.origin === "string") return "principle";
  if (event.origin && "kind" in event.origin && event.origin.kind === "learning_review") return "method";
  return undefined;
}

/**
 * World's one rule for "new" in a range that starts after `sinceMs` (the growth read's
 * exclusive start): first seen after it. What's new and World's weekly count share it.
 */
export const firstSeenAfter = (firstSeenAtMs: number | null | undefined, sinceMs: number | undefined) =>
  sinceMs === undefined || firstSeenAtMs == null || firstSeenAtMs > sinceMs;

/**
 * Rows newest first: names, relationships, reported values, conflicting
 * evidence, and Lens methods or principles. One row per subject; schema and
 * truncation markers are left out, as in the morning message. A claim whose
 * ends are one name is a value reported about it, not a relationship. Changes
 * one publication made that read the same (kind, ends, relation and Source)
 * are one row; `count` says how many.
 *
 * A name or claim is new in the range when it was first seen after `sinceMs`
 * (its first appearance in World, not just in these events) and exists now. Its
 * row belongs to the change that first added it in the range, so a later Source
 * adding facts about it shows those facts, not the name again. One that has
 * left World stays as a dimmed row and is not new. A bounded overview leaves
 * some names and claims out: those are taken to exist, first seen at their
 * first change in the range.
 */
export function whatsNewRows(events: readonly GrowthEvent[] | null | undefined, map: KnowledgeMap | null | undefined, language: string, sinceMs?: number): WhatsNewRow[] {
  const nodes = new Map((map?.nodes ?? []).map((node) => [node.id, node]));
  const lenses = new Map((map?.nodes ?? []).filter((node) => node.recordId && node.kind !== "entity").map((node) => [node.recordId!, node]));
  const claims = new Map<string, KnowledgeMapEdge>();
  const claimEndpoints = new Map<string, Set<string>>();
  for (const edge of map?.edges ?? []) {
    if (edge.kind === "claim" || edge.kind === "fact") {
      const claimId = claimIdForEdge(edge);
      if (!claims.has(claimId)) claims.set(claimId, edge);
      let endpoints = claimEndpoints.get(claimId);
      if (!endpoints) {
        endpoints = new Set<string>();
        claimEndpoints.set(claimId, endpoints);
      }
      endpoints.add(edge.source);
      endpoints.add(edge.target);
    }
  }
  const namesBounded = !!map?.counts?.entity?.truncated;
  const claimsBounded = !!(map?.counts?.claim?.truncated || map?.counts?.fact?.truncated);
  const ordered = relevantEvents(events);
  // The first add of each subject in the range carries it; a later add of the same subject is not news.
  const firstAdd = new Map<string, GrowthEvent>();
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const event = ordered[index]!;
    if ((event.kind === "entity_added" || event.kind === "claim_added") && event.subjectId && !firstAdd.has(`${event.kind}:${event.subjectId}`)) firstAdd.set(`${event.kind}:${event.subjectId}`, event);
  }
  const sources = new Map<string, string>();
  for (const event of ordered) if (event.kind === "source_retained" && event.originMessageId && event.summary.trim() && !sources.has(event.originMessageId)) sources.set(event.originMessageId, event.summary.trim());
  const rows: WhatsNewRow[] = [];
  const nameKey = (publicationKey: string, id: string) => JSON.stringify([publicationKey, id]);
  const names = new Map<string, WhatsNewRow>();
  const seen = new Set<string>();
  const alike = new Map<string, WhatsNewRow>();
  for (const event of ordered) {
    const growth = event.kind as string;
    const origin = event.originMessageId ? sources.get(event.originMessageId) : undefined;
    const source = event.publication?.source;
    const publicationKey = JSON.stringify(event.publication
      ? [event.publication.revisionId, source?.recordId, source?.revisionId]
      : [event.recordId, event.atMs, event.originMessageId]);
    const base = { id: event.eventId, atMs: event.atMs, origin, count: 1, publicationKey, source };
    if (event.kind === "entity_added" && event.subjectId) {
      if (firstAdd.get(`entity_added:${event.subjectId}`) !== event) continue;
      const node = nodes.get(event.subjectId);
      // A name World already had before the range came back, so it is not new.
      if (node && !firstSeenAfter(node.firstSeenAtMs, sinceMs)) continue;
      const gone = node ? node.kind !== "entity" || !!node.archived : !namesBounded;
      const row: WhatsNewRow = { ...base, kind: "name", label: node ? entityLabel(node, language) : event.summary, category: node ? nodeCategory(node) : "other", node: gone ? undefined : node, nameId: event.subjectId, gone };
      names.set(nameKey(publicationKey, event.subjectId), row);
      rows.push(row);
    } else if ((event.kind === "claim_added" || event.kind === "claim_disputed") && event.subjectId) {
      const changed = event.kind === "claim_added" ? "added" : "disputed";
      if (changed === "added" ? firstAdd.get(`claim_added:${event.subjectId}`) !== event : seen.has(`disputed:${event.subjectId}`)) continue;
      seen.add(`${changed}:${event.subjectId}`);
      const edge = claims.get(event.subjectId);
      const endpointSet = claimEndpoints.get(event.subjectId);
      const claimEndpointIds = endpointSet ? [...endpointSet] : undefined;
      if (changed === "added" && edge && !firstSeenAfter(edge.firstSeenAtMs, sinceMs)) continue;
      // The stored proposition is English; the row speaks the interface language through the names and relation.
      const factSubjectId = event.publication?.factSubjectId;
      const a = nodes.get(edge?.source ?? factSubjectId ?? "");
      const b = edge ? nodes.get(edge.target) : undefined;
      const single = !!factSubjectId || edge?.kind === "fact" || (!!a && !!b && oneName(a, b, language));
      const kind = changed === "disputed" ? "conflict" : single ? "fact" : "relationship";
      const link = a && (single || b) ? { a: entityLabel(a, language), b: single || !b ? undefined : entityLabel(b, language), relation: edge?.relation } : undefined;
      // Rows that would read the same, from one publication, are one row.
      const ends = factSubjectId ?? (edge ? single ? edge.source : `${edge.source}>${edge.target}` : event.summary);
      const key = JSON.stringify([kind, ends, edge?.relation ?? "", publicationKey]);
      const factSubjectIds = single ? [...new Set([factSubjectId, edge?.source, edge?.target, ...(claimEndpointIds ?? [])].filter((id): id is string => !!id))] : undefined;
      const same = alike.get(key);
      if (same) {
        same.count += 1;
        if (claimEndpointIds?.length) {
          same.claimEndpointIds = [...new Set([...(same.claimEndpointIds ?? []), ...claimEndpointIds])];
        }
        if (factSubjectIds?.length) {
          same.factSubjectIds = [...new Set([...(same.factSubjectIds ?? []), ...factSubjectIds])];
        }
        continue;
      }
      const gone = (!edge && !claimsBounded && !(kind === "fact" && a && !a.archived)) || (kind !== "conflict" && edge?.status === "withdrawn");
      const row: WhatsNewRow = { ...base, kind, label: event.summary, link, claimId: event.subjectId, edge, gone, factSubjectIds, claimEndpointIds,
        ...(single && a ? { node: gone || a.archived ? undefined : a, category: nodeCategory(a) } : {}) };
      alike.set(key, row);
      rows.push(row);
    } else if ((growth === "claim_ended" || growth === "claim_reopened" || growth === "claim_conflict") && event.summary.trim()) {
      const edge = event.subjectId ? claims.get(event.subjectId) : undefined;
      const endpointSet = event.subjectId ? claimEndpoints.get(event.subjectId) : undefined;
      const claimEndpointIds = endpointSet ? [...endpointSet] : undefined;
      const kind = growth === "claim_ended" ? "ended" : growth === "claim_reopened" ? "reopened" : "disagree";
      const gone = !edge && !claimsBounded;
      rows.push({ ...base, kind, label: event.summary.trim(), claimId: event.subjectId ?? undefined, edge, claimEndpointIds, gone });
    } else if (growth === "lens_superseded" && event.summary.trim()) {
      const node = event.recordId ? lenses.get(event.recordId) : undefined;
      const page = node?.label || event.beforeSummary?.trim() || "";
      const section = event.afterSummary?.trim() || event.summary.trim();
      rows.push({ ...base, kind: "superseded", label: section, page, section, recordId: event.recordId ?? undefined, node, gone: !!node?.archived });
    } else if (event.kind === "lens_created" && event.recordId) {
      const node = lenses.get(event.recordId);
      const kind = lensKind(event, node);
      if (!kind || seen.has(`lens:${event.recordId}`)) continue;
      seen.add(`lens:${event.recordId}`);
      rows.push({ ...base, kind, label: node?.label ?? event.summary, recordId: event.recordId, node, gone: !!node?.archived });
    }
  }
  return rows.filter(row => {
    const name = row.kind === "fact" ? row.factSubjectIds?.map(id => names.get(nameKey(row.publicationKey, id))).find(Boolean) : undefined;
    if (!name) return true;
    name.facts = (name.facts ?? 0) + row.count;
    return false;
  });
}

export type WhatsNewSourceGroup = {
  kind: "source";
  id: string;
  atMs: number;
  source: WorldGrowthSource;
  rows: WhatsNewRow[];
  names: number;
  facts: number;
};
export type WhatsNewEntry = WhatsNewRow | WhatsNewSourceGroup;

const sourceKey = (source: WorldGrowthSource) => JSON.stringify([source.recordId, source.sourceId]);

/**
 * Collapse each Source into one group across the publications in `rows`
 * (newest first): a Source processed in several chunks is one group whose
 * counts add up, dated by its latest change, with its rows newest first.
 */
export function whatsNewEntries(rows: readonly WhatsNewRow[], language: string): WhatsNewEntry[] {
  const bySource = new Map<string, WhatsNewRow[]>();
  for (const row of rows) {
    if (!row.source) continue;
    const key = sourceKey(row.source);
    const changes = bySource.get(key);
    if (changes) changes.push(row);
    else bySource.set(key, [row]);
  }
  const order = new Intl.Collator(language);
  return rows.flatMap<WhatsNewEntry>(row => {
    const source = row.source;
    const key = source && sourceKey(source);
    const changes = key ? bySource.get(key) : undefined;
    if (!source || !changes || changes.length <= SOURCE_GROUP_THRESHOLD) return [row];
    if (changes[0] !== row) return [];
    return [{
      kind: "source", id: `source:${key}`, atMs: row.atMs, source,
      rows: [...changes].sort((a, b) => b.atMs - a.atMs
        || Number(b.kind === "name") - Number(a.kind === "name")
        || order.compare(a.link?.a ?? a.label, b.link?.a ?? b.label)),
      names: changes.filter(item => item.kind === "name" && !item.gone).length,
      facts: changes.reduce((total, item) => total + (item.kind === "fact" ? item.count : item.facts ?? 0), 0),
    }];
  });
}

/**
 * The drawer's totals for its range, over every row (a Source group adds up its
 * rows): new names, new relationships and new disagreements, each counted once.
 * A row that has left World is listed dimmed and not counted.
 */
export function whatsNewTotals(rows: readonly WhatsNewRow[]) {
  const sum = (kind: WhatsNewKind) => rows.reduce((total, row) => total + (row.kind === kind && !row.gone ? row.count : 0), 0);
  return { names: sum("name"), links: sum("relationship"), conflicts: sum("conflict") + sum("disagree") };
}

const startOfDay = (ms: number) => { const day = new Date(ms); day.setHours(0, 0, 0, 0); return day.getTime(); };

/** Rows grouped by local calendar day, newest day first. `daysAgo` is 0 for today. */
export function groupByDay<T extends { atMs: number }>(rows: readonly T[], nowMs: number) {
  const today = startOfDay(nowMs);
  const groups: { dayMs: number; daysAgo: number; rows: T[] }[] = [];
  for (const row of rows) {
    const dayMs = startOfDay(row.atMs);
    const group = groups.at(-1);
    if (group?.dayMs === dayMs) group.rows.push(row);
    else groups.push({ dayMs, daysAgo: Math.round((today - dayMs) / DAY_MS), rows: [row] });
  }
  return groups;
}

export type WhatsNewScope = "followed" | "all";

export type FollowedNeighborhood = {
  watchedIds: Set<string>;
  neighborIds: Set<string>;
  followedLensIds: Set<string>;
};

/**
 * Followed entities, their 1-hop relationship neighbors, and the Lens pages
 * anchored to any followed entity. Built in one linear pass over the projection.
 */
export function followedNeighborhood(map: KnowledgeMap | null | undefined): FollowedNeighborhood {
  const watchedIds = new Set<string>();
  const lensRecordByNode = new Map<string, string>();
  for (const node of map?.nodes ?? []) {
    if (node.kind === "entity") {
      if (!node.archived && node.watched) watchedIds.add(node.id);
    } else if (node.recordId) {
      lensRecordByNode.set(node.id, node.recordId);
    }
  }
  const neighborIds = new Set<string>();
  const followedLensIds = new Set<string>();
  if (!watchedIds.size) return { watchedIds, neighborIds, followedLensIds };
  for (const edge of map?.edges ?? []) {
    if (edge.kind === "claim" && isDrawnRelation(edge)) {
      if (watchedIds.has(edge.source)) neighborIds.add(edge.target);
      if (watchedIds.has(edge.target)) neighborIds.add(edge.source);
    } else if (edge.kind === "applies_to") {
      if (watchedIds.has(edge.target)) {
        followedLensIds.add(edge.source);
        const recordId = lensRecordByNode.get(edge.source);
        if (recordId) followedLensIds.add(recordId);
      } else if (watchedIds.has(edge.source)) {
        followedLensIds.add(edge.target);
        const recordId = lensRecordByNode.get(edge.target);
        if (recordId) followedLensIds.add(recordId);
      }
    }
  }
  return { watchedIds, neighborIds, followedLensIds };
}

/** Whether a change row belongs in the followed-asset digest. */
export function isFollowedWhatsNewRow(row: WhatsNewRow, neighborhood: FollowedNeighborhood): boolean {
  if (!neighborhood.watchedIds.size) return true;
  const touchesWatched = () =>
    !!row.claimEndpointIds?.some((id) => neighborhood.watchedIds.has(id))
    || !!(row.edge && (neighborhood.watchedIds.has(row.edge.source) || neighborhood.watchedIds.has(row.edge.target)));
  if (row.kind === "name") {
    const id = row.nameId ?? row.node?.id;
    return !!id && (neighborhood.watchedIds.has(id) || neighborhood.neighborIds.has(id));
  }
  if (row.kind === "fact") {
    if (row.node?.id && neighborhood.watchedIds.has(row.node.id)) return true;
    if (row.factSubjectIds?.some((id) => neighborhood.watchedIds.has(id))) return true;
    if (touchesWatched()) return true;
    return false;
  }
  if (row.kind === "relationship" || row.kind === "conflict") {
    if (touchesWatched()) return true;
    if (row.node?.id && neighborhood.watchedIds.has(row.node.id)) return true;
    return false;
  }
  if (row.kind === "ended" || row.kind === "reopened" || row.kind === "disagree") {
    if (row.claimEndpointIds?.length || row.edge) return touchesWatched();
    if (row.node?.id) return neighborhood.watchedIds.has(row.node.id);
    // Ended/disputed claims that are absent from the live overview cannot be proven unfollowed; keep high-signal truth updates visible.
    return true;
  }
  if (row.kind === "superseded" || row.kind === "method" || row.kind === "principle") return true;
  if (row.recordId && neighborhood.followedLensIds.has(row.recordId)) return true;
  if (row.node?.id && neighborhood.followedLensIds.has(row.node.id)) return true;
  return false;
}

/**
 * Partition What's new rows into followed-asset digest rows vs remaining World rows.
 * When no entity is followed, every row stays in `followed` so the drawer never opens empty.
 */
export function partitionWhatsNew(rows: readonly WhatsNewRow[], map: KnowledgeMap | null | undefined) {
  const neighborhood = followedNeighborhood(map);
  if (!neighborhood.watchedIds.size) {
    return { hasFollowed: false, followed: [...rows], other: [] as WhatsNewRow[] };
  }
  const followed: WhatsNewRow[] = [];
  const other: WhatsNewRow[] = [];
  for (const row of rows) {
    if (isFollowedWhatsNewRow(row, neighborhood)) followed.push(row);
    else other.push(row);
  }
  return { hasFollowed: true, followed, other };
}

export type GrowthLoad = {
  status: "loading" | "done" | "failed";
  refreshing: boolean;
  events: GrowthEvent[];
  hasMore: boolean;
  loadingMore: boolean;
};

async function fetchGrowthBatch(
  bridge: LoupistBridge,
  loupistId: string,
  sinceMs: number | undefined,
  untilMs: number | undefined,
  revisionId: string | null | undefined,
  startCursor: string | undefined,
  isCurrent: () => boolean,
  maxEvents = MAX_GROWTH_BATCH_EVENTS,
) {
  const batch: GrowthEvent[] = [];
  let cursor = startCursor;
  let pages = 0;
  do {
    const result = await bridge.knowledgeGrowthEvents({
      loupistId,
      sinceMs,
      untilMs,
      worldRevisionId: revisionId ?? undefined,
      limit: GROWTH_PAGE_LIMIT,
      cursor,
      newestFirst: true,
    });
    if (!isCurrent()) return { events: [] as GrowthEvent[], nextCursor: undefined as string | undefined };
    batch.push(...result.events);
    pages += 1;
    const next = result.nextCursor ?? undefined;
    if (next !== undefined && next === cursor) throw new Error("Growth event cursor did not advance");
    cursor = next;
  } while (cursor && batch.length < maxEvents && pages < MAX_GROWTH_BATCH_PAGES);
  return { events: batch, nextCursor: cursor };
}

/**
 * Growth events since `since` (all of them when undefined); `enabled` false skips the read.
 * Bounds each fetch batch at 20,000 events (4 full pages) and exposes `loadMore` when more exist.
 */
export function useGrowthSince(
  bridge: LoupistBridge,
  loupistId: string,
  since: number | undefined,
  enabled: boolean,
  untilMs?: number,
  revisionId?: string | null,
  advance?: () => void,
  maxBatchEvents = MAX_GROWTH_BATCH_EVENTS,
): GrowthLoad & { retry: () => void; loadMore: () => void } {
  const [attempt, setAttempt] = useState(0);
  const scopeKey = `${loupistId}:${since ?? "all"}`;
  const requestKey = JSON.stringify([loupistId, since ?? null, untilMs ?? null, revisionId ?? null, maxBatchEvents, attempt]);
  const seriesGenRef = useRef(0);
  const continuationGenRef = useRef<number | null>(null);
  const advanceRef = useRef(advance);
  advanceRef.current = advance;
  const [state, setState] = useState<GrowthLoad & { scopeKey: string; requestKey: string; generation: number; nextCursor?: string }>({
    scopeKey,
    requestKey,
    generation: 0,
    status: "loading",
    refreshing: false,
    events: [],
    hasMore: false,
    loadingMore: false,
  });
  useEffect(() => {
    const gen = ++seriesGenRef.current;
    continuationGenRef.current = null;
    if (!enabled) {
      return () => {
        seriesGenRef.current += 1;
        continuationGenRef.current = null;
      };
    }
    let active = true;
    const isCurrent = () => active && seriesGenRef.current === gen;
    setState(previous => previous.scopeKey === scopeKey && previous.status === "done"
      ? { ...previous, refreshing: true, hasMore: false, loadingMore: false, nextCursor: undefined }
      : { scopeKey, requestKey, generation: gen, status: "loading", refreshing: false, events: [], hasMore: false, loadingMore: false });
    void readWithWorldRetry(async () => {
      const startMs = since === undefined ? undefined : Math.max(0, Math.floor(since)) + 1;
      if (startMs !== undefined && untilMs !== undefined && startMs > untilMs) {
        return { events: [] as GrowthEvent[], nextCursor: undefined as string | undefined };
      }
      return fetchGrowthBatch(bridge, loupistId, startMs, untilMs, revisionId, undefined, isCurrent, maxBatchEvents);
    }, isCurrent).then(({ events, nextCursor }) => {
      if (isCurrent()) setState({ scopeKey, requestKey, generation: gen, status: "done", refreshing: false, events, hasMore: !!nextCursor, loadingMore: false, nextCursor });
    }).catch(cause => {
      if (!isCurrent()) return;
      if (advanceRef.current && commandErrorCode(cause) === "conflict") advanceRef.current();
      else setState({ scopeKey, requestKey, generation: gen, status: "failed", refreshing: false, events: [], hasMore: false, loadingMore: false });
    });
    return () => {
      active = false;
      seriesGenRef.current += 1;
      continuationGenRef.current = null;
    };
  }, [bridge, loupistId, scopeKey, requestKey, since, enabled, attempt, untilMs, revisionId, maxBatchEvents]);

  const loadMore = useCallback(() => {
    const pinnedGen = state.generation;
    if (
      !enabled
      || state.requestKey !== requestKey
      || pinnedGen !== seriesGenRef.current
      || state.status !== "done"
      || state.refreshing
      || !state.nextCursor
      || state.loadingMore
      || continuationGenRef.current === pinnedGen
    ) {
      return;
    }
    const pinnedKey = state.requestKey;
    const startCursor = state.nextCursor;
    const startMs = since === undefined ? undefined : Math.max(0, Math.floor(since)) + 1;
    const isCurrent = () => seriesGenRef.current === pinnedGen;
    continuationGenRef.current = pinnedGen;
    setState(previous => previous.requestKey === pinnedKey && previous.generation === pinnedGen
      ? { ...previous, loadingMore: true }
      : previous);
    void readWithWorldRetry(
      () => fetchGrowthBatch(bridge, loupistId, startMs, untilMs, revisionId, startCursor, isCurrent, maxBatchEvents),
      isCurrent,
    ).then(({ events, nextCursor }) => {
      if (!isCurrent()) return;
      if (continuationGenRef.current === pinnedGen) continuationGenRef.current = null;
      setState(previous => previous.requestKey !== pinnedKey || previous.generation !== pinnedGen ? previous : {
        ...previous,
        events: [...previous.events, ...events],
        hasMore: !!nextCursor,
        loadingMore: false,
        nextCursor,
      });
    }).catch(cause => {
      if (!isCurrent()) return;
      if (continuationGenRef.current === pinnedGen) continuationGenRef.current = null;
      if (advanceRef.current && commandErrorCode(cause) === "conflict") advanceRef.current();
      else setState(previous => previous.requestKey === pinnedKey && previous.generation === pinnedGen
        ? { ...previous, loadingMore: false }
        : previous);
    });
  }, [bridge, enabled, loupistId, maxBatchEvents, requestKey, revisionId, since, state.generation, state.loadingMore, state.nextCursor, state.refreshing, state.requestKey, state.status, untilMs]);

  const load = state.scopeKey === scopeKey
    ? (state.requestKey === requestKey
        ? (enabled ? state : { ...state, refreshing: false })
        : { ...state, refreshing: enabled, hasMore: false, loadingMore: false })
    : { status: "loading" as const, refreshing: false, events: [], hasMore: false, loadingMore: false };
  return {
    status: load.status,
    refreshing: load.refreshing,
    events: load.events,
    hasMore: load.hasMore,
    loadingMore: load.loadingMore,
    loadMore,
    retry: () => setAttempt((value) => value + 1),
  };
}
