import type { TFunction } from "i18next";
import type { GrowthEvent, KnowledgeMapEdge, KnowledgeMapNode } from "../../contracts/knowledge";
import { formatNumber } from "../../i18n/format";
import { claimIdForEdge, isDrawnRelation } from "../../knowledge/mapItems";
const WEEK_MS = 7 * 86_400_000;

/** Projected entities first seen in the last seven days, never above the entity total. */
export function weeklyNameCount(entities: readonly { firstSeenAtMs?: number }[], nowMs: number, total: number) {
  const since = nowMs - WEEK_MS;
  const count = entities.filter(node => node.firstSeenAtMs != null && node.firstSeenAtMs >= since && node.firstSeenAtMs <= nowMs).length;
  return Math.min(count, Math.max(0, total));
}

/**
 * Followed entities that had a change in the last seven days: newly added themselves,
 * touched by a newly added or status-changed claim/fact/Lens/Journal edge, linked to a
 * newly added direct relationship neighbor, or named by a current-week change event.
 */
export function weeklyFollowedChangeCount(
  nodes: readonly Pick<KnowledgeMapNode, "id" | "kind" | "watched" | "archived" | "firstSeenAtMs">[],
  edges: readonly (Pick<KnowledgeMapEdge, "kind" | "source" | "target" | "firstSeenAtMs" | "lastChangedAtMs"> & { id?: string })[],
  nowMs: number,
  events?: readonly GrowthEvent[] | null,
) {
  const since = nowMs - WEEK_MS;
  const inWeek = (at?: number) => at != null && at >= since && at <= nowMs;
  const watchedIds = new Set<string>();
  const recentEntityIds = new Set<string>();
  const changed = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== "entity" || node.archived) continue;
    const isRecent = inWeek(node.firstSeenAtMs);
    if (isRecent) recentEntityIds.add(node.id);
    if (node.watched) {
      watchedIds.add(node.id);
      if (isRecent) changed.add(node.id);
    }
  }
  if (!watchedIds.size) return 0;
  const needEventIndex = !!events?.length;
  const claimEndpoints = needEventIndex ? new Map<string, Set<string>>() : undefined;
  const neighborToWatched = needEventIndex ? new Map<string, Set<string>>() : undefined;
  for (const edge of edges) {
    if (claimEndpoints && edge.id && (edge.kind === "claim" || edge.kind === "fact")) {
      const claimId = claimIdForEdge(edge as KnowledgeMapEdge);
      let endpoints = claimEndpoints.get(claimId);
      if (!endpoints) {
        endpoints = new Set<string>();
        claimEndpoints.set(claimId, endpoints);
      }
      endpoints.add(edge.source);
      endpoints.add(edge.target);
    }
    const sourceWatched = watchedIds.has(edge.source);
    const targetWatched = watchedIds.has(edge.target);
    if (neighborToWatched && edge.kind === "claim" && isDrawnRelation(edge)) {
      if (sourceWatched) {
        let owners = neighborToWatched.get(edge.target);
        if (!owners) { owners = new Set<string>(); neighborToWatched.set(edge.target, owners); }
        owners.add(edge.source);
      }
      if (targetWatched) {
        let owners = neighborToWatched.get(edge.source);
        if (!owners) { owners = new Set<string>(); neighborToWatched.set(edge.source, owners); }
        owners.add(edge.target);
      }
    }
    if (!sourceWatched && !targetWatched) continue;
    if (inWeek(edge.firstSeenAtMs) || inWeek(edge.lastChangedAtMs)) {
      if (sourceWatched) changed.add(edge.source);
      if (targetWatched) changed.add(edge.target);
      continue;
    }
    if (edge.kind === "claim" && isDrawnRelation(edge)) {
      if (sourceWatched && recentEntityIds.has(edge.target)) changed.add(edge.source);
      if (targetWatched && recentEntityIds.has(edge.source)) changed.add(edge.target);
    }
  }
  if (events?.length) {
    for (const event of events) {
      if (!inWeek(event.atMs)) continue;
      if (event.kind === "entity_added" && event.subjectId) {
        if (watchedIds.has(event.subjectId)) changed.add(event.subjectId);
        for (const owner of neighborToWatched?.get(event.subjectId) ?? []) changed.add(owner);
      } else if (
        event.kind === "claim_added"
        || event.kind === "claim_disputed"
        || event.kind === "claim_ended"
        || event.kind === "claim_reopened"
        || event.kind === "claim_conflict"
        || event.kind === "claim_withdrawn"
      ) {
        const factSubjectId = event.publication?.factSubjectId;
        if (factSubjectId && watchedIds.has(factSubjectId)) changed.add(factSubjectId);
        if (event.subjectId) {
          for (const endpoint of claimEndpoints?.get(event.subjectId) ?? []) {
            if (watchedIds.has(endpoint)) changed.add(endpoint);
          }
        }
      }
    }
  }
  return changed.size;
}

export type WorldStatus = {
  shownNames: number;
  totalNames: number;
  bounded: boolean;
  links: number;
  disagreements: number;
  weekly: number;
  /** Followed assets with changes in the last seven days. */
  weeklyFollowed?: number;
  /** Whether this Loupist currently follows at least one entity in World. */
  hasFollowed?: boolean;
};

/**
 * The toolbar counters, each with its unit, joined by " · ".
 * When followed assets changed this week, that count leads instead of dumping raw
 * unfollowed name counts; a bounded World leaves out the unbounded weekly name count.
 */
export function worldStatusLine(t: TFunction<"knowledge">, input: WorldStatus) {
  const names = input.bounded
    ? t("map.bounded", { shown: formatNumber(input.shownNames), total: formatNumber(input.totalNames) })
    : t("map.statsNameCount", { count: input.shownNames, formattedCount: formatNumber(input.shownNames) });
  const parts = [names, t("map.statsLinks", { count: input.links, formattedCount: formatNumber(input.links) })];
  if ((input.weeklyFollowed ?? 0) > 0) {
    parts.push(t("map.weeklyFollowed", { count: input.weeklyFollowed!, formattedCount: formatNumber(input.weeklyFollowed!) }));
  } else if (!input.hasFollowed && !input.bounded && input.weekly > 0) {
    parts.push(t("map.weeklyNames", { count: input.weekly, formattedCount: formatNumber(input.weekly) }));
  }
  if (input.disagreements > 0) parts.push(t("map.disagreements", { count: input.disagreements, formattedCount: formatNumber(input.disagreements) }));
  return parts.join(" · ");
}
