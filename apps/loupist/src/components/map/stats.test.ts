import type { TFunction } from "i18next";
import i18n from "../../i18n";
import type { GrowthEvent, KnowledgeMap } from "../../contracts/knowledge";
import { partitionWhatsNew, whatsNewRows } from "./whatsNew";
import { weeklyFollowedChangeCount, weeklyNameCount, worldStatusLine } from "./stats";

const t = i18n.getFixedT(null, "knowledge") as TFunction<"knowledge">;
const tKo = i18n.getFixedT("ko", "knowledge") as TFunction<"knowledge">;
const NOW = Date.parse("2026-06-15T00:00:00Z");
const day = 86_400_000;

it("names each counter and leaves the weekly count out of a bounded World", () => {
  expect(worldStatusLine(t, { shownNames: 1375, totalNames: 1375, bounded: false, links: 1588, disagreements: 3, weekly: 12 }))
    .toBe("1,375 names · 1,588 relationships · 12 new names this week · 3 disagreements");
  expect(worldStatusLine(t, { shownNames: 991, totalNames: 1375, bounded: true, links: 1588, disagreements: 3, weekly: 12 }))
    .toBe("Showing 991 of 1,375 names · 1,588 relationships · 3 disagreements");
  expect(worldStatusLine(t, { shownNames: 1, totalNames: 1, bounded: false, links: 0, disagreements: 0, weekly: 0 })).toBe("1 name · 0 relationships");
});

it("prioritizes followed-asset changes over raw unfollowed weekly counts in EN and KO", () => {
  expect(worldStatusLine(t, { shownNames: 1000, totalNames: 5000, bounded: true, links: 2000, disagreements: 0, weekly: 851, weeklyFollowed: 7, hasFollowed: true }))
    .toBe("Showing 1,000 of 5,000 names · 2,000 relationships · 7 followed assets changed");
  expect(worldStatusLine(tKo, { shownNames: 1000, totalNames: 5000, bounded: true, links: 2000, disagreements: 0, weekly: 851, weeklyFollowed: 7, hasFollowed: true }))
    .toBe("이름 5,000개 중 1,000개 표시 · 관계 2,000개 · 관심 자산 7개에 변화");
  // When followed assets exist but none changed this week, omit the noisy raw unfollowed name count.
  expect(worldStatusLine(t, { shownNames: 400, totalNames: 400, bounded: false, links: 500, disagreements: 0, weekly: 120, weeklyFollowed: 0, hasFollowed: true }))
    .toBe("400 names · 500 relationships");
});

it("counts distinct followed assets changed in the past 7 days via self, claims, facts, Lens, or new 1-hop neighbors", () => {
  const nodes = [
    { id: "tsmc", kind: "entity" as const, watched: true, firstSeenAtMs: NOW - 30 * day },
    { id: "nvda", kind: "entity" as const, watched: true, firstSeenAtMs: NOW - 2 * day },
    { id: "aapl", kind: "entity" as const, watched: true, firstSeenAtMs: NOW - 30 * day },
    { id: "msft", kind: "entity" as const, watched: true, firstSeenAtMs: NOW - 30 * day },
    { id: "archived", kind: "entity" as const, watched: true, archived: true, firstSeenAtMs: NOW - day },
    { id: "new-supplier", kind: "entity" as const, watched: false, firstSeenAtMs: NOW - day },
    { id: "unrelated", kind: "entity" as const, watched: false, firstSeenAtMs: NOW - day },
  ];
  const edges = [
    // New fact on tsmc within 7 days.
    { kind: "fact" as const, source: "tsmc", target: "tsmc", firstSeenAtMs: NOW - day },
    // Duplicate change on tsmc still counts tsmc once.
    { kind: "claim" as const, source: "new-supplier", target: "tsmc", firstSeenAtMs: NOW - 2 * day },
    // Old claim touching aapl, but neighbor new-supplier was added this week.
    { kind: "claim" as const, source: "new-supplier", target: "aapl", firstSeenAtMs: NOW - 20 * day },
    // Old claim touching msft and old neighbor -> not changed this week.
    { kind: "claim" as const, source: "msft", target: "tsmc", firstSeenAtMs: NOW - 20 * day },
    // Unfollowed edge -> ignored.
    { kind: "claim" as const, source: "unrelated", target: "new-supplier", firstSeenAtMs: NOW - day },
  ];
  // Changed followed assets: tsmc (recent fact + claim), nvda (new entity), aapl (new 1-hop neighbor). msft & archived excluded.
  expect(weeklyFollowedChangeCount(nodes, edges, NOW)).toBe(3);
});

it("counts projected entities first seen this week and never more than the total", () => {
  const entities = [
    { firstSeenAtMs: NOW - day },
    { firstSeenAtMs: NOW - 8 * day },
    { firstSeenAtMs: NOW + day },
    {},
  ];
  expect(weeklyNameCount(entities, NOW, 100)).toBe(1);
  expect(weeklyNameCount(entities, NOW, 0)).toBe(0);
});

it("counts an older followed claim disputed this week so the weekly indicator matches the Following conflict digest", () => {
  const twelveDaysAgo = NOW - 12 * day;
  const today = NOW - 60_000;
  const nodes = [
    { id: "a", label: "Company A", kind: "entity" as const, entityKind: "Organization", degree: 1, watched: true, firstSeenAtMs: twelveDaysAgo },
    { id: "b", label: "Company B", kind: "entity" as const, entityKind: "Organization", degree: 1, watched: false, firstSeenAtMs: twelveDaysAgo },
  ];
  const edgeWithoutLastChanged = {
    id: "claim-old",
    kind: "claim" as const,
    source: "a",
    target: "b",
    relation: "SUPPLIES",
    status: "disputed" as const,
    firstSeenAtMs: twelveDaysAgo,
  };
  const edgeWithLastChanged = {
    ...edgeWithoutLastChanged,
    lastChangedAtMs: today,
  };
  const disputeEvent: GrowthEvent = {
    eventId: "gev-dispute",
    loupistId: "loupist",
    atMs: today,
    kind: "claim_disputed",
    recordId: "world",
    subjectId: "claim-old",
    originChatId: null,
    originMessageId: null,
    actor: "processing",
    summary: "A supply to B disputed",
    beforeSummary: null,
    afterSummary: null,
  };
  const map = { nodes, edges: [edgeWithLastChanged], counts: {}, unmatchedWatchlist: [], worldRevisionId: "rev", generatedAtMs: NOW } as unknown as KnowledgeMap;
  const digest = partitionWhatsNew(whatsNewRows([disputeEvent], map, "en", NOW - 7 * day), map);
  expect(digest.followed).toHaveLength(1);
  expect(digest.followed[0]!.kind).toBe("conflict");
  // Both the host-provided `lastChangedAtMs` AND current-week growth events count the followed asset.
  expect(weeklyFollowedChangeCount(nodes, [edgeWithLastChanged], NOW)).toBe(1);
  expect(weeklyFollowedChangeCount(nodes, [edgeWithoutLastChanged], NOW, [disputeEvent])).toBe(1);
});

it("counts a retained followed claim withdrawn this week on first visit without a badge event feed", () => {
  const twelveDaysAgo = NOW - 12 * day;
  const withdrawnToday = NOW - 60_000;
  const nodes = [
    { id: "a", label: "Company A", kind: "entity" as const, entityKind: "Organization", degree: 1, watched: true, firstSeenAtMs: twelveDaysAgo },
    { id: "b", label: "Company B", kind: "entity" as const, entityKind: "Organization", degree: 1, watched: false, firstSeenAtMs: twelveDaysAgo },
  ];
  const withdrawnEdge = {
    id: "claim-withdrawn-old",
    kind: "claim" as const,
    source: "a",
    target: "b",
    relation: "SUPPLIES",
    status: "withdrawn" as const,
    firstSeenAtMs: twelveDaysAgo,
    lastChangedAtMs: withdrawnToday,
  };
  expect(weeklyFollowedChangeCount(nodes, [withdrawnEdge], NOW)).toBe(1);
});
