import i18n from "@/i18n";
import { priceChange } from "../market/pricePoints";
import { assetRowHighlight, assetTasksFor, followingBadges, listingLabel, questionSubject, relatedResearchSessions, trackDailyFor } from "./assetListing";
import type { AssetPage } from "../../contracts/assets";
import type { ChatThread, ScheduledTaskListItem } from "../../types";

const task = (patch: Partial<ScheduledTaskListItem>): ScheduledTaskListItem => ({
  kind: "custom", id: "task", loupist_id: "loupist", revision: 1, title: "Watch", prompt: "", schedule: { kind: "daily", hour: 8, minute: 0, timezone: "UTC" },
  target: { kind: "new_chat" }, session_thread_id: null, model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
  status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null, awaiting_confirmation: false, latest_run: null, ...patch,
});

it.each([
  ["check", task({ trigger: { fire_once: false, script: { name: "band", version: 1, sha256: "ab" }, summary: "", tools: [], args: { asset_ids: ["nvda"] }, state: "on", script_state: {}, evaluations: [], counters: { today: { day: "", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false }, approved_versions: [], stale_after_days: 5, reads_per_check: 1 } }), "check"],
  ["failing check", task({ subjects: [{ asset: "nvda" }], trigger: { fire_once: false, script: { name: "band", version: 1, sha256: "ab" }, summary: "", tools: [], args: {}, state: "failing", script_state: {}, evaluations: [], counters: { today: { day: "", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false }, approved_versions: [], stale_after_days: 5, reads_per_check: 1 } }), "check"],
  ["watch preset", task({ preset: "price-move", subjects: [{ asset: "nvda" }] }), "watch"],
  ["custom watch", task({ subjects: [{ asset: "nvda" }] }), "watch"],
  ["daily", task({ kind: "learning" as ScheduledTaskListItem["kind"], preset: "asset-daily", subjects: [{ asset: "nvda" }] }), "daily"],
] as const)("badges an active %s", (_label, item, kind) => {
  const badges = followingBadges("nvda", [item]);
  expect(badges.map(badge => badge.kind)).toContain(kind);
  if (_label === "daily") expect(badges.map(badge => badge.kind)).toEqual(["daily"]);
  if (_label === "failing check") expect(badges.find(badge => badge.kind === "check")?.failing).toBe(true);
});

it("matches only the host-stamped single-asset Track daily preset and excludes weekly and multi-asset programs (P1-02, P2-03)", () => {
  const daily = task({ id: "daily", kind: "learning", preset: "asset-daily", subjects: [{ asset: "nvda" }] });
  const weekly = task({ id: "weekly", kind: "learning", schedule: { kind: "weekly", days: [1], hour: 8, minute: 0, timezone: "UTC" }, subjects: [{ asset: "nvda" }] });
  const multi = task({ id: "multi", kind: "learning", preset: "asset-daily", subjects: [{ asset: "nvda" }, { asset: "amd" }] });
  const paused = task({ id: "paused", kind: "learning", preset: "asset-daily", status: "paused", subjects: [{ asset: "nvda" }] });
  const awaiting = task({ id: "awaiting", kind: "learning", preset: "asset-daily", awaiting_confirmation: true, subjects: [{ asset: "nvda" }] });
  const watch = task({ id: "watch", subjects: [{ asset: "nvda" }] });
  expect(trackDailyFor("nvda", [daily, weekly, multi, paused, awaiting, watch]).map(item => item.id)).toEqual(["daily"]);
  expect(followingBadges("nvda", [weekly, multi, paused, awaiting])).toEqual([]);
  expect(trackDailyFor("other", [daily])).toEqual([]);
});

it("omits a change when no earlier stored close exists and never treats that as zero", () => {
  expect(priceChange({ value: 10, date: "2026-11-24" }, [])).toBeNull();
  expect(priceChange({ value: 10, date: "2026-11-24" }, [{ value: 7, close: 8, date: "2026-11-20" }, { value: 9, date: "2026-11-24" }])).toEqual({ delta: 2, percent: 0.25, date: "2026-11-20" });
});

it("compares an intraday Micron quote with the prior trading session across midnight UTC", () => {
  const quote = { date: "2026-12-01T00:10:00Z", value: 719.51 };
  const today = { date: "2026-11-30", value: quote.value };
  const friday = { date: "2026-11-27", value: 701, close: 700 };
  const change = priceChange(quote, [today, friday], "NASDAQ");
  expect(change?.delta).toBeCloseTo(19.51);
  expect((change?.percent ?? 0) * 100).toBeCloseTo(2.79);
  expect(priceChange(quote, [today, { value: 699, date: friday.date }], "NASDAQ")).toBeNull();
  expect(priceChange(quote, [{ ...friday, close: quote.value }], "NASDAQ")?.delta).toBe(0);
});

it("uses amount-only for a zero baseline and absolute denominator for negative baselines (Finding 6)", () => {
  expect(priceChange({ value: 12, date: "2026-11-24" }, [{ value: 0, close: 0, date: "2026-11-20" }])).toEqual({
    delta: 12,
    percent: null,
    date: "2026-11-20",
  });
  expect(priceChange({ value: -5, date: "2026-11-24" }, [{ value: -10, close: -10, date: "2026-11-20" }])).toEqual({
    delta: 5,
    percent: 0.5,
    date: "2026-11-20",
  });
});

it("matches asset tasks by subject id, trigger asset_ids, or name and sorts awaiting before active and paused", () => {
  const bySubject = task({ id: "paused", status: "paused", title: "Zeta", subjects: [{ asset: "nvda" }] });
  const byTriggerArg = task({
    id: "active-check", title: "Alpha", subjects: undefined,
    trigger: { fire_once: false, script: { name: "band", version: 1, sha256: "ab" }, summary: "", tools: [], args: { asset_ids: ["nvda"] }, state: "on", script_state: {}, evaluations: [], counters: { today: { day: "", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false }, approved_versions: [], stale_after_days: 5, reads_per_check: 1 },
  });
  const byName = task({ id: "awaiting-name", status: "paused", awaiting_confirmation: true, title: "Name match", subjects: [{ name: "  nvidia corp " }] });
  const completed = task({ id: "done", status: "completed", subjects: [{ asset: "nvda" }] });
  const declined = task({ id: "declined", declined_in_visit: 1, subjects: [{ asset: "nvda" }] });
  const briefing = task({ id: "briefing", kind: "briefing", subjects: [{ asset: "nvda" }] });
  const unreadable = task({ id: "broken", prompt: "", last_error: "unreadable_task", subjects: [{ asset: "nvda" }] });
  expect(assetTasksFor("nvda", [bySubject, completed, declined, briefing, unreadable, byTriggerArg, byName], "NVIDIA CORP").map(item => item.id))
    .toEqual(["awaiting-name", "active-check", "paused"]);
});

it("labels a stored kosdaq board as KOSDAQ SE and keeps a Korean country listing", () => {
  expect(listingLabel("en")({ ticker: "005290", exchange: "kosdaq" }, true)).toBe("005290 · KOSDAQ SE");
  expect(listingLabel("en")({ ticker: "005290", exchange: "KQ", exchangeName: "kosdaq" }, true)).toBe("005290 · KOSDAQ SE");
  expect(listingLabel("ko")({ exchange: "konex" })).toBe("KONEX");
  expect(listingLabel("en")({ exchange: "KE", exchangeName: "코넥스" })).toBe("KONEX");
  expect(listingLabel("ko")({ exchange: "KS", exchangeName: "South Korea" })).toBe("대한민국");
  expect(listingLabel("en")({ ticker: "005290" }, true)).toBe("005290");
});

it("formats asset question subjects concisely without exchange codes", () => {
  expect(questionSubject("NVIDIA CORP", "NVDA")).toBe("NVIDIA CORP (NVDA)");
  expect(questionSubject("삼성전자", "005930")).toBe("삼성전자 (005930)");
  expect(questionSubject("Hanbit Heavy")).toBe("Hanbit Heavy");
  expect(questionSubject("NVDA", "nvda")).toBe("NVDA");
});

it.each([
  ["en", "Added", "Ended (Nov 29, 2026)", "Disputed"],
  ["ko", "추가", "종료 (2026년 11월 29일)", "출처 엇갈림"],
])("preserves World change status in the %s row highlight", async (locale, added, ended, disputed) => {
  await i18n.changeLanguage(locale);
  try {
    const proposition = "Hanul supplies Morrow under an exclusive contract.";
    const highlight = (kind: string) => assetRowHighlight({
      sinceRead: {
        changes: [{ kind, proposition, invalidAt: { precision: "day", value: "2026-11-29" } }],
        lens: [],
      },
    } as unknown as AssetPage);
    expect(highlight("added")).toBe(`${added} · ${proposition}`);
    expect(highlight("ended")).toBe(`${ended} · ${proposition}`);
    expect(highlight("disputed")).toBe(`${disputed} · ${proposition}`);
  } finally {
    await i18n.changeLanguage("en");
  }
});

it("picks a clean one-line agent highlight across read, sinceRead feed, and reasons", () => {
  const empty = {
    asset: { assetId: "kr-005930", name: "삼성전자", reference: null, followedAtMs: 1, createdAtMs: 0 },
    revision: 1,
    entityId: null,
    read: null,
    reasons: [],
    lines: [],
    currentPrice: null,
    savedRead: null,
    priceSetupRunning: false,
    sinceRead: null,
    map: null,
  } as unknown as AssetPage;
  expect(assetRowHighlight(empty)).toBeNull();
  expect(assetRowHighlight(undefined)).toBeNull();

  expect(assetRowHighlight({
    ...empty,
    reasons: [{ journalId: "j-1", text: "Memory ASP recovery supports FY26 margin expansion.", createdAtMs: 1, updatedAtMs: 1 }],
  })).toBe("Memory ASP recovery supports FY26 margin expansion.");

  expect(assetRowHighlight({
    ...empty,
    sinceRead: {
      counts: {},
      changes: [{ kind: "added", claimId: "c1", proposition: "Q4 operating profit beat consensus.", validAt: null, invalidAt: null }],
      lens: [],
      pending: 0,
      failed: 0,
      capped: false,
      next: "",
    },
    reasons: [{ journalId: "j-1", text: "Fallback reason", createdAtMs: 1, updatedAtMs: 1 }],
  })).toBe("Added · Q4 operating profit beat consensus.");

  expect(assetRowHighlight({
    ...empty,
    read: {
      verdict: "holding",
      since: "2026-12-03",
      started: false,
      latestMove: {
        moveId: "mv-1",
        assetId: "kr-005930",
        from: undefined,
        to: "holding",
        factDate: "2026-12-03",
        reason: "HBM3E qualification progress stays intact.",
        actor: "loupist",
        atMs: 1,
        undone: false,
        evidence: [],
        seenAtMs: 1,
      },
      undoMoveId: undefined,
    },
  })).toBe("Holding up since Dec 3 — HBM3E qualification progress stays intact.");
});

it("matches related research sessions by asset name, ticker, origin chats, or task threads while excluding home chats", () => {
  const thread = (id: string, title: string, extra: Partial<ChatThread> = {}): ChatThread => ({
    id,
    loupist_id: "lou",
    title,
    updated_at: "2026-12-01T00:00:00Z",
    use_memory: true,
    update_memory: false,
    messages: [],
    ...extra,
  });
  const samsungThreads = [
    thread("home-lou", "삼성전자 home thread", { home: true }),
    thread("t1", "삼성전자 HBM4 공급 점검"),
    thread("t2", "005930 주주환원 정리"),
  ];
  expect(relatedResearchSessions(samsungThreads, { assetId: "kr-005930", name: "삼성전자", ticker: "005930" }).map(item => item.id)).toEqual(["t1", "t2"]);

  const nvdaThreads = [
    thread("t3", "NVDAX synthetic check"),
    thread("t4", "NVDA Q3 datacenter review"),
    thread("t5", "Origin analysis", { updated_at: "2026-12-02T00:00:00Z" }),
    thread("t6", "Task run session", { updated_at: "2026-12-03T00:00:00Z" }),
  ];
  expect(relatedResearchSessions(nvdaThreads, {
    assetId: "us-nvda",
    name: "NVIDIA CORP",
    ticker: "NVDA",
    originChatIds: ["t5"],
    taskThreadIds: ["t6"],
  }).map(item => item.id)).toEqual(["t6", "t5", "t4"]);
});
