import i18n from "@/i18n";
import { act } from "@testing-library/react";
import { allowanceHeader, cadencePhrase, canApproveTrigger, editableSubjectChips, friendlyTimeZone, holdSentence, isTriggerArgRelevant, learnedOutcomeText, learnedThingCount, learningBudgetText, learningCapReached, learningPresetText, learningDefaultCadence, learningDepthText, learningKeepsText, learningReportText, learningRowOutcome, learningScopeText, localCadenceLabel, localizeTriggerError, localizeTriggerReading, localizeTriggerSummary, metDryRunDays, relativeRun, runUndoText, runUsageText, runWording, SCHEDULE_SECTIONS, scheduleSection, scheduledModelRows, subjectChipModel, taskKindKey, taskRowOutcome, tellsYouKey, triggerArgumentRows, triggerAssetChips, whenMetSummary } from "./scheduledPresentation";
import type { TaskTrigger } from "../../contracts/generated";
import type { ScheduledTaskListItem } from "../../types";

it("phrases a Monday through Friday cadence as weekdays", () => {
  expect(cadencePhrase({ kind: "weekly", days: [5, 1, 4, 2, 3], hour: 8, minute: 30, timezone: "Asia/Seoul" })).toMatch(/^Weekdays /);
  expect(cadencePhrase({ kind: "weekly", days: [1], hour: 9, minute: 0, timezone: "Asia/Seoul" })).toMatch(/^Weekly on Mon at /);
});

it("describes the next run as today or tomorrow in the task time zone, across spring and fall DST boundaries (P2-05)", async () => {
  const now = Date.parse("2026-10-14T00:00:00Z");
  expect(relativeRun(Date.parse("2026-10-14T08:30:00Z"), now, "UTC")).toMatch(/^Today at /);
  expect(relativeRun(Date.parse("2026-10-15T08:30:00Z"), now, "UTC")).toMatch(/^Tomorrow at /);
  expect(relativeRun(null, now)).toBe("—");

  // Spring forward in America/New_York: 2025-03-08 23:30 EST -> 2025-03-10 00:30 EDT is 2 calendar days later (Monday, NOT Tomorrow).
  const springNow = Date.parse("2025-03-09T04:30:00Z"); // Sat Mar 8 23:30 EST
  const springMonday = Date.parse("2025-03-10T04:30:00Z"); // Mon Mar 10 00:30 EDT
  const springSunday = Date.parse("2025-03-09T13:00:00Z"); // Sun Mar 9 09:00 EDT
  expect(relativeRun(springMonday, springNow, "America/New_York")).toMatch(/^Monday at /);
  expect(relativeRun(springSunday, springNow, "America/New_York")).toMatch(/^Tomorrow at /);

  // Fall back in America/New_York: 2025-11-02 00:30 EDT -> 2025-11-02 23:30 EST is still Today, and Nov 3 is Tomorrow.
  const fallNow = Date.parse("2025-11-02T04:30:00Z"); // Sun Nov 2 00:30 EDT
  const fallSameDay = Date.parse("2025-11-03T04:30:00Z"); // Sun Nov 2 23:30 EST
  const fallNextDay = Date.parse("2025-11-03T13:00:00Z"); // Mon Nov 3 08:00 EST
  expect(relativeRun(fallSameDay, fallNow, "America/New_York")).toMatch(/^Today at /);
  expect(relativeRun(fallNextDay, fallNow, "America/New_York")).toMatch(/^Tomorrow at /);

  // Non-DST zone (Asia/Seoul) with a mismatched UI locale (ko on America/New_York).
  await i18n.changeLanguage("ko");
  try {
    expect(relativeRun(springSunday, springNow, "America/New_York")).toContain("내일");
    expect(relativeRun(springMonday, springNow, "America/New_York")).not.toContain("내일");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("filters inapplicable or empty trigger args, extracts asset chips, and structures model settings rows", () => {
  expect(isTriggerArgRelevant("band_percent", 5, { preset: "fact-changes", scriptName: "world-change" })).toBe(false);
  expect(isTriggerArgRelevant("band_percent", 5, { preset: "price-move", scriptName: "price-band" })).toBe(true);
  expect(isTriggerArgRelevant("empty_str", "   ")).toBe(false);
  expect(isTriggerArgRelevant("empty_arr", [])).toBe(false);
  expect(isTriggerArgRelevant("empty_obj", {})).toBe(false);

  const names = new Map([["asset-1", "Samsung Electronics"]]);
  expect(triggerArgumentRows(
    { band_percent: 5, asset_ids: ["asset-1"], blank: "", empty: [] },
    names,
    { scriptName: "world-change", preset: "fact-changes" },
  )).toEqual([{ key: "asset_ids", label: "Assets", value: "Samsung Electronics" }]);

  expect(triggerAssetChips("asset_ids", ["asset-1", "missing"], names)).toEqual(["Samsung Electronics", "Removed asset"]);
  expect(triggerAssetChips("asset_ids", ["asset-1"], null)).toBeNull();
  expect(triggerAssetChips("asset_names", ["NVDA", " "], names)).toEqual(["NVDA"]);

  const rows = scheduledModelRows({
    thinking_level: "",
    run_options: {},
    model_selection: {
      model: { name: "GPT-5.6 Luna" },
      is_default: true,
      thinking_level: "medium",
      thinking_levels: ["medium"],
      run_controls: [{ id: "performance", label: "Speed", choices: [{ id: "standard", label: "Standard" }] }],
      run_options: { performance: "standard" },
    },
  } as unknown as ScheduledTaskListItem);
  expect(rows.map(r => [r.key, r.label, r.value])).toEqual([
    ["model", "Model", "Auto (GPT-5.6 Luna)"],
    ["effort", "Reasoning", "Medium (default)"],
    ["speed", "Speed", "Standard (default)"],
  ]);
});

it("shows a saved when-met line, a preset's locale line, or one generic line", () => {
  expect(whenMetSummary("Tell me the move.")).toBe("Tell me the move.");
  expect(whenMetSummary("schedule.preset.priceMove.whenMet")).toBe("You are told the move, both prices and their dates, and what is reported about why.");
  expect(whenMetSummary(undefined, "price-move")).toBe("You are told the move, both prices and their dates, and what is reported about why.");
  expect(whenMetSummary(undefined, "filings-and-results")).toBe("You are told when the check is met.");
  expect(whenMetSummary(undefined)).toBe("You are told when the check is met.");
});

it("calls a task with a trigger a check that tells you when the check is met", () => {
  expect(tellsYouKey({ trigger: { summary: "x" }, report: "every_run" })).toBe("schedule.whenCheckMet");
  expect(tellsYouKey({ report: "when_met" })).toBe("schedule.whenMet");
  expect(tellsYouKey({ report: "every_run" })).toBe("schedule.everyRun");
  expect(taskKindKey({ kind: "custom", trigger: {} })).toBe("schedule.kind.check");
  expect(taskKindKey({ kind: "custom" })).toBe("schedule.kind.custom");
  expect(taskKindKey({ kind: "briefing" })).toBe("schedule.kind.custom");
  expect(scheduleSection({ kind: "briefing" })).toBe("research");
  expect(taskKindKey({ kind: "learning", trigger: {} })).toBe("schedule.kind.learning");
  expect([...SCHEDULE_SECTIONS]).toEqual([
    scheduleSection({ kind: "custom", trigger: {} }),
    scheduleSection({ kind: "custom" }),
    scheduleSection({ kind: "learning", trigger: {} }),
  ]);
  expect(runWording("briefing")).toBe("custom");
  expect(runWording("learning")).toBe("learning");
  expect(runWording("custom")).toBe("custom");
});

it("renders arguments as label and value rows and names assets", () => {
  const names = new Map([["asset-1", "Northwind"]]);
  expect(triggerArgumentRows({ band_percent: 5, asset_names: ["Northwind"] }, names)).toEqual([
    { key: "band_percent", label: "band_percent", value: "5" },
    { key: "asset_names", label: "Assets", value: "Northwind" },
  ]);
  expect(triggerArgumentRows({ asset_ids: ["asset-1", "gone"] }, names)[0]).toEqual({
    key: "asset_ids", label: "Assets", value: "Northwind, Removed asset",
  });
  expect(triggerArgumentRows({ asset_ids: ["asset-1"] }, null)[0]?.value).toBe("asset-1");
});

it("lists only the dry-run days the check would have been met", () => {
  expect(metDryRunDays([
    { date: "2026-11-12", outcome: "met", reading: "Northwind +6.2%" },
    { date: "2026-11-13", outcome: "not_met", reading: "inside the band" },
    { date: "2026-11-14", outcome: "met", reading: "Northwind −7.4%" },
  ])).toEqual([
    { date: "2026-11-12", outcome: "met", reading: "Northwind +6.2%" },
    { date: "2026-11-14", outcome: "met", reading: "Northwind −7.4%" },
  ]);
});

it("names allowance, holds, learning outcomes and track-daily states", async () => {
  const bucket = (used: number, state: string) => ({ limit: 2_000, used, state });
  expect(allowanceHeader(bucket(1_599, "ok"))).toBeNull();
  expect(allowanceHeader({ limit: 0, used: 0, state: "off" })).toBeNull();
  expect(allowanceHeader(bucket(1_600, "warning"))).toEqual({ tone: "warning", text: "80% of today's allowance used" });
  expect(allowanceHeader(bucket(2_000, "reached"))).toEqual({ tone: "plain", text: "Waiting for tomorrow's allowance" });
  expect(holdSentence("allowance")).toBe("Waiting for tomorrow's allowance");
  expect(holdSentence("daily_allowance")).toBe("Waiting for tomorrow's allowance");
  expect(holdSentence("plan_limit")).toBe("Your AI plan's limit was reached. Runs resume tomorrow.");
  expect(holdSentence("out_of_credit")).toBe("This account is out of credit.");
  expect(holdSentence("other")).toBeNull();

  const usage = (outcome: string, status = "succeeded", requests = 12) => runUsageText({ status, quiet: false, budget: { requests, outcome }, usage: { requests } });
  expect(usage("none")).toBe("12 requests · finished");
  expect(usage("soft")).toBe("12 requests · finished");
  expect(usage("refused", "interrupted")).toBe("12 requests · stopped at its request limit");
  expect(usage("cancelled", "interrupted")).toBe("12 requests · stopped at its request limit");
  expect(runUsageText({ status: "succeeded", quiet: true, budget: { requests: 1, outcome: "none" } })).toBe("1 request · nothing to report");
  expect(runUsageText({ status: "failed", budget: { requests: 4, outcome: "none" } })).toBe("4 requests · couldn't finish");
  expect(runUsageText({ status: "running", budget: { requests: 2, outcome: "none" } })).toBe("2 requests · running");
  expect(runUsageText({ status: "succeeded" })).toBeNull();

  const row = (patch: Parameters<typeof learningRowOutcome>[0]) => learningRowOutcome(patch, false);
  expect(row({ status: "active", latest_run: { status: "running", summary: "Later" } })).toBe("Running…");
  expect(row({ status: "active", hold: { reason: "allowance" }, latest_run: { status: "succeeded", summary: "Saved" } })).toBe("Waiting for tomorrow's allowance");
  expect(row({ status: "active", hold: { reason: "plan_limit" } })).toBe("Your AI plan's limit was reached. Runs resume tomorrow.");
  expect(row({ status: "active", hold: { reason: "out_of_credit" } })).toBe("This account is out of credit.");
  expect(learningRowOutcome({ status: "active", latest_run: { status: "succeeded", summary: "Saved" } }, true)).toBe("Waiting for another learning run");
  expect(row({ status: "active", latest_run: { status: "interrupted", budget: { outcome: "cancelled" }, summary: "Partial" } })).toBe("Stopped at its request limit.");
  expect(row({ status: "active", latest_run: { status: "interrupted", budget: { outcome: "refused" } } })).toBe("Stopped at its request limit.");
  expect(row({ status: "active", latest_run: { status: "failed", summary: "No" } })).toBe("Couldn't finish this learning");
  expect(row({ status: "active", latest_run: { status: "succeeded", quiet: true, summary: "Quiet" } })).toBe("Nothing to report");
  expect(row({ status: "active", latest_run: { status: "succeeded", summary: "Chip demand held up." } })).toBe("Chip demand held up.");
  expect(row({ status: "paused" })).toBeNull();

  const names = new Map([["asset-1", "Northwind"], ["asset-2", "Harbor"], ["asset-3", "Cedar"], ["asset-4", "Delta"]]);
  const chips = subjectChipModel([
    { asset: "asset-1" }, { asset: "missing" }, { name: "A theme" }, { world: "world-1" }, { lens: "lens-1" },
  ], names);
  expect(chips.shown.map(chip => chip.label)).toEqual(["Northwind", "Removed asset", "A theme"]);
  expect(chips.shown.map(chip => chip.assetId)).toEqual(["asset-1", undefined, undefined]);
  expect(chips.extra).toBe(2);
  expect(chips.shown.some(chip => JSON.stringify(chip).includes("world-1") || JSON.stringify(chip).includes("lens-1"))).toBe(false);

  // Deduplicates repeated labels (including Unicode NFD vs NFC and case-equivalent names) before limiting.
  const deduped = subjectChipModel([
    { lens: "lens-1" },
    { lens: "lens-2" },
    { name: "Cafe\u0301" },
    { name: "café" },
    { name: "SK hynix" },
    { name: "sk hynix" },
    { world: "world-1" },
    { world: "world-2" },
    { asset: "asset-1" },
    { asset: "asset-2" },
  ], names);
  expect(deduped.shown.map(chip => chip.label)).toEqual(["Lens", "Cafe\u0301", "SK hynix"]);
  expect(deduped.extra).toBe(3);

  // Editable chips keep 1-to-1 entries and exact source indexes without display dedup shifting them (P1-3).
  const editable = editableSubjectChips([
    { lens: "lens-1" },
    { lens: "lens-2" },
    { name: "HBM4" },
  ], names);
  expect(editable.map(chip => ({ label: chip.label, index: chip.index }))).toEqual([
    { label: "Lens", index: 0 },
    { label: "Lens", index: 1 },
    { label: "HBM4", index: 2 },
  ]);

  expect(learningDepthText("deep")).toBe("Deep");
  expect(learningScopeText({ connections: "all_enabled", web: true })).toBe("Every connection turned on for this Loupist · Web research on");
  expect(learningScopeText({ connections: ["conn-a", "conn-b"], web: false })).toBe("2 connections · Web research off");
  expect(learningScopeText({ connections: ["conn-a", "conn-b"], web: false })).not.toContain("conn-a");
  expect(learningKeepsText({ sources: true, lens: false, asset_reads: true })).toBe("Sources, Asset reads");
  expect(learningKeepsText({ sources: false, lens: false, asset_reads: false })).toBe("Nothing kept");
  expect(learningReportText("when_new")).toBe("When there is something new");
  expect(learningReportText(undefined)).toBe("When there is something new");
  expect(learningBudgetText({ soft: 8, hard: 12 })).toBe("Up to 12 requests a run, wrapping up near 8.");
  expect(learningCapReached("up to 20 learning programs can be active in this Loupist")).toBe(20);
  expect(learningCapReached("up to 7 learning programs can be active in this Loupist")).toBe(7);
  expect(learningCapReached("scheduled task compare-and-swap")).toBeNull();
  expect(runUndoText(2)).toBe("Undid this run. 2 sections changed since and were kept.");
  expect(learnedThingCount([{ title: "Harbor", outcomes: [{}, {}] }, { title: "Cedar", outcomes: [] }])).toBe(3);
  expect(learnedOutcomeText([{ outcome: "added" }, { outcome: "section_went_stale" }, { outcome: "added" }])).toBe("Added");

  expect(learningDefaultCadence("UTC")).toMatch(/Weekdays/);
  expect(learningDefaultCadence("UTC")).toMatch(/6:30/);
  expect(localCadenceLabel({ kind: "daily", hour: 8, minute: 0, timezone: "Asia/Seoul" }, "Asia/Seoul")).not.toContain("Standard Time");
  expect(localCadenceLabel({ kind: "daily", hour: 8, minute: 0, timezone: "Asia/Seoul" }, "America/New_York")).toMatch(/Korea(?:n)? Standard Time/);

  await i18n.changeLanguage("ko");
  try {
    expect(allowanceHeader(bucket(1_600, "warning"))?.text).toBe("오늘 허용량의 80%를 사용했습니다");
    expect(allowanceHeader(bucket(2_000, "reached"))?.text).toBe("내일 허용량을 기다리는 중입니다");
    expect(holdSentence("out_of_credit")).toBe("이 계정의 크레딧이 떨어졌습니다.");
    expect(usage("refused", "interrupted")).toBe("요청 12회 · 요청 한도에서 멈췄습니다");
    expect(row({ status: "active", latest_run: { status: "interrupted", budget: { outcome: "cancelled" } } })).toBe("요청 한도에서 멈췄습니다.");
    expect(learningRowOutcome({ status: "active" }, true)).toBe("다른 학습 실행을 기다리는 중입니다");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("filters inapplicable or empty trigger args, extracts asset chips, and structures model settings rows", () => {
  expect(isTriggerArgRelevant("band_percent", 5, { preset: "fact-changes", scriptName: "world-change" })).toBe(false);
  expect(isTriggerArgRelevant("band_percent", 5, { preset: "price-move", scriptName: "price-band" })).toBe(true);
  expect(isTriggerArgRelevant("empty_str", "   ")).toBe(false);
  expect(isTriggerArgRelevant("empty_arr", [])).toBe(false);
  expect(isTriggerArgRelevant("empty_obj", {})).toBe(false);

  const names = new Map([["asset-1", "Samsung Electronics"]]);
  expect(triggerArgumentRows(
    { band_percent: 5, asset_ids: ["asset-1"], blank: "", empty: [] },
    names,
    { scriptName: "world-change", preset: "fact-changes" },
  )).toEqual([{ key: "asset_ids", label: "Assets", value: "Samsung Electronics" }]);

  expect(triggerAssetChips("asset_ids", ["asset-1", "missing"], names)).toEqual(["Samsung Electronics", "Removed asset"]);
  expect(triggerAssetChips("asset_ids", ["asset-1"], null)).toBeNull();
  expect(triggerAssetChips("asset_names", ["NVDA", " "], names)).toEqual(["NVDA"]);

  const rows = scheduledModelRows({
    thinking_level: "",
    run_options: {},
    model_selection: {
      model: { name: "GPT-5.6 Luna" },
      is_default: true,
      thinking_level: "medium",
      thinking_levels: ["medium"],
      run_controls: [{ id: "performance", label: "Speed", choices: [{ id: "standard", label: "Standard" }] }],
      run_options: { performance: "standard" },
    },
  } as unknown as ScheduledTaskListItem);
  expect(rows.map(r => [r.key, r.label, r.value])).toEqual([
    ["model", "Model", "Auto (GPT-5.6 Luna)"],
    ["effort", "Reasoning", "Medium (default)"],
    ["speed", "Speed", "Standard (default)"],
  ]);
});

it("names a time zone in words and drops the IANA id", () => {
  const named = friendlyTimeZone("Asia/Seoul", "en");
  expect(named).toMatch(/Korea(?:n)? Standard Time/);
  expect(named).not.toContain("Asia/Seoul");
  expect(friendlyTimeZone("Not/AZone", "en")).toBe("Not/AZone");
});

it("names every bundled learning preset and no other id", () => {
  expect(["asset-daily", "theme", "company-filings", "macro-series", "question", "market"].map(learningPresetText))
    .toEqual(["Track daily", "Theme", "Company filings", "Economic series", "Question", "Market"]);
  expect(learningPresetText("weather-patterns")).toBeNull();
  expect(learningPresetText(undefined)).toBeNull();
});

it("computes trigger approval readiness and compact row outcomes for every task kind", () => {
  const dry = {
    replay_mode: "replayed" as const, today_met: false, today_reading: "Northwind −1.2%", today_outcome: "not_met" as const,
    fired_on: [], replayed: 10, unreplayed: 0, days: [], reads: 2,
    scores: { previous_met: 0, next_met: 0, compared: 0, days: [] },
  };
  const baseTrigger = {
    fire_once: false, script: { name: "price-band", version: 3, sha256: "ab" },
    summary: "Price band", tools: [], args: {}, state: "proposed", script_state: {},
    evaluations: [], counters: { today: { day: "2026-11-24", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
    approved_versions: [], stale_after_days: 5, reads_per_check: 1,
  } as unknown as TaskTrigger;
  expect(canApproveTrigger(baseTrigger)).toBeNull();
  expect(canApproveTrigger({ ...baseTrigger, proposal_test: dry })).toEqual({ version: 3, sha256: "ab" });
  expect(canApproveTrigger({ ...baseTrigger, proposal_test: { ...dry, error: "NameError" } })).toBeNull();
  expect(canApproveTrigger({ ...baseTrigger, pending: { version: 4, sha256: "cd", test: dry } })).toBeNull();
  expect(canApproveTrigger({ ...baseTrigger, pending: { version: 4, sha256: "cd", test: dry, configuration: { fire_once: false, summary: "Updated", args: {}, tools: [], reads_per_check: 1 } } })).toEqual({ version: 4, sha256: "cd" });

  const makeTask = (patch: Partial<ScheduledTaskListItem>) => ({
    id: "t1", loupist_id: "l1", kind: "custom", title: "Watch", prompt: "", revision: 1, status: "active",
    awaiting_confirmation: false, schedule: { kind: "once", at_ms: 0 }, target: { kind: "new_chat" },
    model_profile_id: "m", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false,
    next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null, session_thread_id: null,
    latest_run: null,
    ...patch,
  }) as unknown as ScheduledTaskListItem;

  expect(taskRowOutcome(makeTask({ awaiting_confirmation: true, terms: "New filings" }), false)).toEqual({ text: "New filings" });
  expect(taskRowOutcome(makeTask({ awaiting_confirmation: true, trigger: { ...baseTrigger, when_met_summary: "Alert on 5% move." } }), false)).toEqual({ text: "Alert on 5% move." });
  expect(taskRowOutcome(makeTask({ trigger: { ...baseTrigger, state: "failing" } }), false)).toEqual({ text: "Check stopped — needs attention", failed: true });
  expect(taskRowOutcome(makeTask({ trigger: { ...baseTrigger, state: "on", last: { at_ms: 500, scheduled_for_ms: 500, outcome: "not_met", reading: "Northwind −1.2%", evidence: {}, version: 3, sha256: "ab", reads: 1, coalesced: false, ledger: [] } } }), false))
    .toEqual({ text: "Not met · Northwind −1.2%" });
  expect(taskRowOutcome(makeTask({ latest_run: { status: "succeeded", quiet: true, summary: "Quiet", started_at_ms: 100 } as never }), false))
    .toEqual({ text: "Nothing to report" });
  expect(taskRowOutcome(makeTask({ latest_run: { status: "succeeded", quiet: false, summary: "Revenue rose 14%.", started_at_ms: 100 } as never }), false))
    .toEqual({ text: "Revenue rose 14%." });
  expect(taskRowOutcome(makeTask({ latest_run: { status: "failed", quiet: false, summary: "", started_at_ms: 100 } as never }), false))
    .toEqual({ text: "Couldn't finish this scheduled research", failed: true });
});

it("localizes saved Fact changes terms and the evaluation deadline error", async () => {
  const summary = "A fact about 삼성전자 ended, is current again or is contradicted, or a Lens section went out of date";
  const allFollowed = summary.replace("삼성전자", "every asset the user follows");
  const custom = "A fact about 삼성전자 was corrected";
  const timeout = "The check exceeded its evaluation time limit.";
  expect(localizeTriggerSummary(summary, "fact-changes")).toBe(summary);
  expect(localizeTriggerError(timeout)).toBe(timeout);

  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(localizeTriggerSummary(summary, "fact-changes")).toBe("삼성전자에 관한 사실이 끝나거나, 다시 유효해지거나, 상충되거나, 렌즈 섹션이 오래되었을 때");
    expect(localizeTriggerSummary(allFollowed, "fact-changes")).toMatch(/^모든 관심자산에 관한 사실/u);
    expect(localizeTriggerSummary(custom, "fact-changes")).toBe(custom);
    expect(localizeTriggerSummary(summary)).toBe(summary);
    expect(localizeTriggerError(timeout)).toBe("점검 시간이 제한을 초과했습니다.");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("localizes Fact changes terms clipped at the host's 160-character limit", async () => {
  const assets = "Taiwan Semiconductor Manufacturing Company, Samsung Electronics Company Limited, SK Hynix Semiconductor Corporation";
  const saved = `A fact about ${assets} ended, is current again or is c`;
  const unicodeAssets = "𠮷".repeat(141);
  const customAtLimit = `A fact about ${"x".repeat(147)}`;
  expect([...saved]).toHaveLength(160);
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    const terms = "에 관한 사실이 끝나거나, 다시 유효해지거나, 상충되거나, 렌즈 섹션이 오래되었을 때";
    expect(localizeTriggerSummary(saved, "fact-changes")).toBe(assets + terms);
    expect(localizeTriggerSummary(`A fact about ${unicodeAssets} ended`, "fact-changes")).toBe(unicodeAssets + terms);
    expect(localizeTriggerSummary(customAtLimit, "fact-changes")).toBe(customAtLimit);
    expect(localizeTriggerSummary(saved.slice(0, -1), "fact-changes")).toBe(saved.slice(0, -1));
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("localizes bundled English trigger readings cleanly in Korean without English leaks", async () => {
  expect(localizeTriggerReading("No asset beyond the band")).toBe("No asset beyond the band");
  const baseTrigger = {
    fire_once: false, script: { name: "price-band", version: 3, sha256: "ab" },
    summary: "Price band", tools: [], args: {}, state: "on", script_state: {},
    evaluations: [], counters: { today: { day: "2026-12-01", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
    approved_versions: [], stale_after_days: 5, reads_per_check: 1,
  } as unknown as TaskTrigger;
  const bandTask = {
    id: "t-ko", loupist_id: "l1", kind: "custom", title: "Watch", prompt: "", revision: 1, status: "active",
    awaiting_confirmation: false, schedule: { kind: "once", at_ms: 0 }, target: { kind: "new_chat" },
    model_profile_id: "m", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false,
    next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null, session_thread_id: null,
    latest_run: null,
    trigger: { ...baseTrigger, last: { at_ms: 500, scheduled_for_ms: 500, outcome: "not_met", reading: "No asset beyond the band", evidence: {}, version: 3, sha256: "ab", reads: 1, coalesced: false, ledger: [] } },
  } as unknown as ScheduledTaskListItem;

  const timeoutTask: ScheduledTaskListItem = {
    ...bandTask,
    trigger: { ...bandTask.trigger!, last: {
      ...bandTask.trigger!.last!, outcome: "error", reading: "", error: "The check took more than 20 seconds.",
    } },
  };
  expect(taskRowOutcome(timeoutTask, false)).toEqual({ text: "Error · The check took more than 20 seconds.", failed: true });
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(taskRowOutcome(timeoutTask, false)).toEqual({ text: "오류 · 확인에 20초 넘게 걸렸습니다.", failed: true });
    expect(localizeTriggerReading("No asset beyond the band")).toBe("변동 기준을 넘은 자산 없음");
    expect(localizeTriggerReading("fallback", { reading_key: "noLevelCrossed" })).toBe("기준 가격을 넘은 자산 없음");
    expect(localizeTriggerReading("fallback", { reading_key: "recordedListedItems", reading_params: { count: 3 } })).toBe("목록 항목 3건 기록됨");
    expect(localizeTriggerReading("No level crossed")).toBe("기준 가격을 넘은 자산 없음");
    expect(localizeTriggerReading("No volume spike")).toBe("거래량 급증 없음");
    expect(localizeTriggerReading("No new item")).toBe("새 항목 없음");
    expect(localizeTriggerReading("No new fact")).toBe("새 사실 없음");
    expect(localizeTriggerReading("Recorded the starting point")).toBe("기준 시점 기록됨");
    expect(localizeTriggerReading("Recorded 3 listed items")).toBe("목록 항목 3건 기록됨");
    expect(localizeTriggerReading("NVIDIA above 150")).toBe("NVIDIA 150 상향 돌파");
    expect(localizeTriggerReading("삼성전자 below 60,000 · Unavailable: SK하이닉스")).toBe("삼성전자 60,000 하향 이탈 · 확인 불가: SK하이닉스");
    expect(localizeTriggerReading("삼성전자 volume 2.4x its median")).toBe("삼성전자 거래량 중앙값 대비 2.4배");
    expect(taskRowOutcome(bandTask, false)).toEqual({ text: "미충족 · 변동 기준을 넘은 자산 없음" });
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("filters inapplicable or empty trigger args, extracts asset chips, and structures model settings rows", () => {
  expect(isTriggerArgRelevant("band_percent", 5, { preset: "fact-changes", scriptName: "world-change" })).toBe(false);
  expect(isTriggerArgRelevant("band_percent", 5, { preset: "price-move", scriptName: "price-band" })).toBe(true);
  expect(isTriggerArgRelevant("empty_str", "   ")).toBe(false);
  expect(isTriggerArgRelevant("empty_arr", [])).toBe(false);
  expect(isTriggerArgRelevant("empty_obj", {})).toBe(false);

  const names = new Map([["asset-1", "Samsung Electronics"]]);
  expect(triggerArgumentRows(
    { band_percent: 5, asset_ids: ["asset-1"], blank: "", empty: [] },
    names,
    { scriptName: "world-change", preset: "fact-changes" },
  )).toEqual([{ key: "asset_ids", label: "Assets", value: "Samsung Electronics" }]);

  expect(triggerAssetChips("asset_ids", ["asset-1", "missing"], names)).toEqual(["Samsung Electronics", "Removed asset"]);
  expect(triggerAssetChips("asset_ids", ["asset-1"], null)).toBeNull();
  expect(triggerAssetChips("asset_names", ["NVDA", " "], names)).toEqual(["NVDA"]);

  const rows = scheduledModelRows({
    thinking_level: "",
    run_options: {},
    model_selection: {
      model: { name: "GPT-5.6 Luna" },
      is_default: true,
      thinking_level: "medium",
      thinking_levels: ["medium"],
      run_controls: [{ id: "performance", label: "Speed", choices: [{ id: "standard", label: "Standard" }] }],
      run_options: { performance: "standard" },
    },
  } as unknown as ScheduledTaskListItem);
  expect(rows.map(r => [r.key, r.label, r.value])).toEqual([
    ["model", "Model", "Auto (GPT-5.6 Luna)"],
    ["effort", "Reasoning", "Medium (default)"],
    ["speed", "Speed", "Standard (default)"],
  ]);
});
