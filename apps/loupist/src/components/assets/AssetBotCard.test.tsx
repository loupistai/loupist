import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { expect, it, vi } from "vitest";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ScheduledTaskListItem } from "@/types";
import { OpenProvider } from "../navigation/Open";
import { AssetBotCard } from "./AssetBotCard";

const weekly = { kind: "weekly" as const, days: [1, 2, 3, 4, 5], hour: 6, minute: 30, timezone: "UTC" };

function taskFixture(patch: Partial<ScheduledTaskListItem> = {}): ScheduledTaskListItem {
  return {
    id: "task-1", loupist_id: "loupist-quality", kind: "custom", title: "Northwind watch", prompt: "Watch Northwind.",
    revision: 2, status: "active", awaiting_confirmation: false, schedule: weekly, target: { kind: "new_chat" },
    model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false,
    next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
    session_thread_id: null, latest_run: null, subjects: [{ asset: "asset-test" }],
    ...patch,
  };
}

it.each([
  {
    language: "en",
    emptyCopy: "Nothing tracks Northwind automatically yet. Tell Bot what to watch or keep learning for this asset.",
    cta: "+ Delegate tracking to Bot",
    moves: "Major moves & catalysts",
    learn: "Keep learning regularly",
    lines: "Check my thesis lines",
    banned: "AI charges",
  },
  {
    language: "ko",
    emptyCopy: "아직 Northwind에 설정된 자동 추적이나 학습이 없습니다. 지켜볼 조건이나 정리할 주제를 봇에게 맡겨 보십시오.",
    cta: "+ 봇에게 추적 맡기기",
    moves: "주요 변동·이슈 알림",
    learn: "정기 학습·정리",
    lines: "내 기준선 점검",
    banned: "AI 요금",
  },
] as const)("renders zero switches and delegates tracking to Bot in $language", async ({ language, emptyCopy, cta, moves, learn, lines, banned }) => {
  const original = i18n.language;
  const user = userEvent.setup();
  await act(async () => { await i18n.changeLanguage(language); });
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const open = vi.fn(async () => undefined);
    vi.spyOn(bridge, "assetsList").mockResolvedValue([{
      assetId: "asset-test", name: "Northwind", reference: { ticker: "NWD", exchange: "US" }, followedAtMs: 1, createdAtMs: 0,
    } as never]);
    vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([]);

    const { rerender } = render(<OpenProvider open={open}>
      <AssetBotCard bridge={bridge} loupistId="loupist-quality" assetId="asset-test" hasLines={false} name="Northwind" />
    </OpenProvider>);

    expect(await screen.findByText(emptyCopy)).toBeVisible();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(banned, { exact: false })).toBeNull();

    await user.click(screen.getByRole("button", { name: cta }));
    expect(open).toHaveBeenLastCalledWith({ kind: "ask-bot", text: expect.stringContaining("Northwind (NWD, US)") });

    await user.click(screen.getByRole("button", { name: moves }));
    expect(open).toHaveBeenLastCalledWith({ kind: "ask-bot", text: expect.stringContaining("Northwind (NWD, US)") });

    await user.click(screen.getByRole("button", { name: learn }));
    expect(open).toHaveBeenLastCalledWith({ kind: "ask-bot", text: expect.stringContaining("Northwind (NWD, US)") });

    rerender(<OpenProvider open={open}>
      <AssetBotCard bridge={bridge} loupistId="loupist-quality" assetId="asset-test" hasLines name="bitcoin" />
    </OpenProvider>);
    expect(screen.getByRole("button", { name: lines })).toBeVisible();
    await user.click(screen.getByRole("button", { name: lines }));
    expect(open).toHaveBeenLastCalledWith({ kind: "ask-bot", text: expect.stringContaining("bitcoin") });
  } finally {
    await act(async () => { await i18n.changeLanguage(original); });
  }
});

it("lists active, paused, trigger-arg-matched, and shared tasks with inline Pause, Resume, Open, and outcomes", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const open = vi.fn(async () => undefined);
  const setStatus = vi.spyOn(bridge, "scheduledTaskSetStatus").mockResolvedValue(taskFixture({ status: "paused" }));
  vi.spyOn(bridge, "assetsList").mockResolvedValue([{
    assetId: "asset-test", name: "Northwind", reference: null, followedAtMs: 1, createdAtMs: 0,
  } as never]);
  vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([
    taskFixture({
      id: "daily", kind: "learning", preset: "asset-daily", title: "Northwind each weekday", revision: 3, status: "active",
      hold: { reason: "allowance", local_day: "2026-11-25", provider: null },
    }),
    taskFixture({
      id: "check-arg", title: "Band check", revision: 4, status: "paused", subjects: undefined,
      trigger: {
        script: { name: "price-band", version: 1, sha256: "aa" }, state: "on", summary: "5% band", tools: [],
        args: { asset_ids: ["asset-test"] }, reads_per_check: 1, approved_versions: [], script_state: {}, evaluations: [],
        counters: { today: { day: "2026-11-25", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
        stale_after_days: 5,
      },
    }),
    taskFixture({
      id: "shared-program", kind: "learning", title: "Semiconductors", revision: 5, status: "active",
      subjects: [{ asset: "asset-test" }, { asset: "other-asset" }],
      latest_run: { status: "succeeded", quiet: false, summary: "New filing." } as never,
    }),
  ]);
  vi.spyOn(bridge, "usageSummary").mockResolvedValue({
    allowance: { learningRunning: true, background: { limit: 400, used: 0, reserved: 0, state: "ok" }, worldChat: { limit: 300, used: 0, reserved: 0, state: "ok" }, worldShare: { used: 0, limit: 200 }, providerHolds: {} },
  } as never);

  render(<OpenProvider open={open}>
    <AssetBotCard bridge={bridge} loupistId="loupist-quality" assetId="asset-test" hasLines={false} name="Northwind" />
  </OpenProvider>);

  const dailyRow = (await screen.findByText("Northwind each weekday")).closest("li")!;
  expect(dailyRow).toHaveTextContent("Waiting for tomorrow's allowance");
  await user.click(within(dailyRow).getByRole("button", { name: "Pause" }));
  expect(setStatus).toHaveBeenCalledWith({ loupist_id: "loupist-quality", task_id: "daily", expected_revision: 3, status: "paused" });

  const checkRow = screen.getByText("Band check").closest("li")!;
  await user.click(within(checkRow).getByRole("button", { name: "Resume" }));
  expect(setStatus).toHaveBeenCalledWith({ loupist_id: "loupist-quality", task_id: "check-arg", expected_revision: 4, status: "active" });

  const sharedRow = screen.getByText("Semiconductors").closest("li")!;
  await waitFor(() => expect(sharedRow).toHaveTextContent("Waiting for another learning run"));
  expect(within(sharedRow).getByText("Shared")).toBeVisible();
  expect(within(sharedRow).queryByRole("button", { name: "Pause" })).toBeNull();
  await user.click(within(sharedRow).getByRole("button", { name: "Open" }));
  expect(open).toHaveBeenCalledWith({ kind: "schedule", taskId: "shared-program" });
});

it("confirms awaiting proposals inline or routes untested checks to Review", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const open = vi.fn(async () => undefined);
  const confirm = vi.spyOn(bridge, "scheduledTaskConfirm").mockResolvedValue(taskFixture());
  const approve = vi.spyOn(bridge, "scheduledTriggerApprove").mockResolvedValue(taskFixture());
  const dry = {
    today_met: false, today_reading: "Northwind −1.2%", today_outcome: "not_met" as const,
    fired_on: [], replayed: 10, unreplayed: 0, days: [], reads: 2,
    scores: { previous_met: 0, next_met: 0, compared: 0, days: [] },
  };
  const baseTrigger = {
    script: { name: "price-band", version: 2, sha256: "ab".repeat(32) }, state: "proposed" as const,
    summary: "5% band", when_met_summary: "Alert on 5% move.", tools: [], args: { asset_ids: ["asset-test"] },
    reads_per_check: 1, approved_versions: [], script_state: {}, evaluations: [],
    counters: { today: { day: "2026-11-25", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
    stale_after_days: 5,
  };
  vi.spyOn(bridge, "assetsList").mockResolvedValue([{ assetId: "asset-test", name: "Northwind", reference: null, followedAtMs: 1, createdAtMs: 0 } as never]);
  vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([
    taskFixture({ id: "proposal-1", title: "Filings watch", status: "paused", awaiting_confirmation: true, revision: 6, terms: "New filings" }),
    taskFixture({ id: "tested-check", title: "Price check", status: "paused", awaiting_confirmation: true, revision: 7, trigger: { ...baseTrigger, proposal_test: dry } }),
    taskFixture({ id: "untested-check", title: "Fact changes", status: "paused", awaiting_confirmation: true, revision: 8, trigger: baseTrigger }),
  ]);

  render(<OpenProvider open={open}>
    <AssetBotCard bridge={bridge} loupistId="loupist-quality" assetId="asset-test" hasLines={false} name="Northwind" />
  </OpenProvider>);

  const proposalRow = (await screen.findByText("Filings watch")).closest("li")!;
  await user.click(within(proposalRow).getByRole("button", { name: "Turn on" }));
  expect(confirm).toHaveBeenCalledWith({ loupist_id: "loupist-quality", task_id: "proposal-1", expected_revision: 6 });

  const testedRow = screen.getByText("Price check").closest("li")!;
  await user.click(within(testedRow).getByRole("button", { name: "Turn on" }));
  expect(approve).toHaveBeenCalledWith({
    loupist_id: "loupist-quality", task_id: "tested-check", expected_revision: 7, version: 2, sha256: "ab".repeat(32),
  });

  const untestedRow = screen.getByText("Fact changes").closest("li")!;
  await user.click(within(untestedRow).getByRole("button", { name: "Review" }));
  expect(open).toHaveBeenCalledWith({ kind: "schedule", taskId: "untested-check" });
});

it("treats a check with one subject and two asset ids as shared", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const open = vi.fn(async () => undefined);
  const setStatus = vi.spyOn(bridge, "scheduledTaskSetStatus");
  vi.spyOn(bridge, "assetsList").mockResolvedValue([{
    assetId: "asset-test", name: "Northwind", reference: null, followedAtMs: 1, createdAtMs: 0,
  } as never]);
  vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([
    taskFixture({
      id: "shared-check", title: "Cross-asset band", status: "active",
      subjects: [{ asset: "asset-test" }],
      trigger: {
        script: { name: "price-band", version: 1, sha256: "aa" }, state: "on", summary: "5% band", tools: [],
        args: { asset_ids: ["asset-test", "other-asset"] }, reads_per_check: 1, approved_versions: [], script_state: {}, evaluations: [],
        counters: { today: { day: "2026-11-25", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
        stale_after_days: 5,
      },
    }),
  ]);

  render(<OpenProvider open={open}>
    <AssetBotCard bridge={bridge} loupistId="loupist-quality" assetId="asset-test" hasLines={false} name="Northwind" />
  </OpenProvider>);

  const row = (await screen.findByText("Cross-asset band")).closest("li")!;
  expect(within(row).getByText("Shared")).toBeVisible();
  expect(within(row).queryByRole("button", { name: "Pause" })).toBeNull();
  expect(within(row).queryByRole("button", { name: "Resume" })).toBeNull();
  await user.click(within(row).getByRole("button", { name: "Open" }));
  expect(open).toHaveBeenCalledWith({ kind: "schedule", taskId: "shared-check" });
  expect(setStatus).not.toHaveBeenCalled();
});

it("shows calm unfollowed copy with zero switches and zero delegation buttons", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "assetsList").mockResolvedValue([{ assetId: "asset-test", name: "Northwind", reference: null, followedAtMs: null, createdAtMs: 0 } as never]);
  vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([]);

  render(<OpenProvider open={vi.fn(async () => undefined)}>
    <AssetBotCard bridge={bridge} loupistId="loupist-quality" assetId="asset-test" hasLines={false} name="Northwind" followed={false} />
  </OpenProvider>);

  expect(await screen.findByText("Follow Northwind to have Bot watch or learn about it on a schedule.")).toBeVisible();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: /Delegate tracking/ })).toBeNull();
});

it("keeps local schedule controls enabled while offline and displays the offline note", async () => {
  const onlineSpy = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "assetsList").mockResolvedValue([{ assetId: "asset-test", name: "Northwind", reference: null, followedAtMs: 1, createdAtMs: 0 } as never]);
    vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([taskFixture({ id: "live-1", title: "Northwind watch" })]);

    render(<OpenProvider open={vi.fn(async () => undefined)}>
      <AssetBotCard bridge={bridge} loupistId="loupist-quality" assetId="asset-test" hasLines={false} name="Northwind" />
    </OpenProvider>);

    expect(await screen.findByText("Offline — requests you send in Bot wait until you're back online.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "+ Delegate tracking to Bot" })).toBeEnabled();
  } finally {
    onlineSpy.mockRestore();
  }
});
