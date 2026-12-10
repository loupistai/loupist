import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TaskTrigger, TriggerScores } from "../../contracts/generated";
import type { ChatMessage, LoupistBridge } from "../../types";
import { ThreadDelivery } from "./ThreadDelivery";
import i18n from "../../i18n";
import { attentionTransport } from "../../test/attention";
import { TriggerCard } from "./TriggerCard";

const schedule = { kind: "interval", every_minutes: 45 } as const;
const baseline = { name: "price-band", version: 3, sha256: "ab".repeat(32) };
const approved = { ...baseline, at_ms: 1 };
type SavedScores = TriggerScores & { baseline?: typeof baseline };
const reviewedScores: SavedScores = { baseline, previous_met: 2, next_met: 1, compared: 4, days: [] };

const trigger = (patch: Partial<TaskTrigger> = {}): TaskTrigger => ({
  fire_once: false, script: { name: "price-band", version: 3, sha256: "ab".repeat(32) },
  summary: "Prices outside a 5 percent band",
  tools: [{ name: "price" }, { name: "followed" }],
  args: { band_percent: 5 },
  state: "proposed",
  script_state: {},
  evaluations: [],
  counters: { today: { day: "2026-11-24", evaluations: 1, reads: 2, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
  approved_versions: [],
  stale_after_days: 5,
  reads_per_check: 4,
  proposal_test: {
    replay_mode: "replayed" as const, today_met: false, today_reading: "Northwind −1.2%", today_outcome: "not_met",
    fired_on: ["2026-11-12", "2026-11-24"], replayed: 18, unreplayed: 2,
    days: [{ date: "2026-11-12", outcome: "met", reading: "Northwind +6.2%" }, { date: "2026-11-24", outcome: "met", reading: "Northwind −7.4%" }],
    reads: 8,
    scores: reviewedScores,
  },
  ...patch,
});

function bridge(extra: Partial<LoupistBridge> = {}, kind: "proposal" | "triggerUpdate" = "proposal", revision = 7): LoupistBridge {
  const item = { scope: { loupist: "desk" }, kind, loupistId: "desk", loupistName: "Desk", recordId:"task", title:"Check", atMs:1, expectedRevision:revision };
  const host = attentionTransport([item]);
  return {
    scheduledTriggerGet: async ({ version }) => ({ code: "import loupist\n", summary: "Prices", version: version ?? 3, sha256: (version === 4 ? "cd" : "ab").repeat(32), task: {} as never }),
    scheduledTriggerApprove: async () => ({ id: "task" } as never),
    scheduledTriggerTest: async () => ({ at_ms: 1, scheduled_for_ms: 1, outcome: "not_met", reading: "No asset beyond the band", evidence: {}, version: 3, sha256: "ab".repeat(32), reads: 1, coalesced: false, ledger: [] }),
    scheduledTriggerRevert: async () => ({ id: "task" } as never),
    ...host.transport, ...extra,
  } as LoupistBridge;
}

it("shows the dry run, both versions' scores, and the code", async () => {
  const user = userEvent.setup();
  render(<TriggerCard trigger={trigger({ state: "update_proposed", approved, pending: { version: 4, sha256: "cd".repeat(32), test: trigger().proposal_test } })} bridge={bridge({}, "triggerUpdate")} loupistId="desk" taskId="task" schedule={schedule} revision={7} prompt="Report the move." />);
  expect(screen.getByText(/Checked on today's data: not met/)).toBeVisible();
  expect(screen.getByText(/2 days could not be replayed/)).toBeVisible();
  expect(screen.getByText(/Nov 12|2026-11-12/)).toBeVisible();
  expect(screen.getByText(/approved version was met 2 times/)).toBeVisible();
  expect(await screen.findByRole("button", { name: "Update to v4" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "View code" }));
  const code = await screen.findByText(/import loupist/);
  const controls = screen.getByRole("button", { name: "Update to v4" });
  expect(code).toBeVisible();
  expect(code.closest("dl")).toBeNull();
  expect(controls.closest("dl")).toBeNull();
  expect(code.closest(".trigger-review")).toContainElement(controls);
});

it("names reviewed providers and omits unresolved connection ids", async () => {
  const id = `custom-${"1".repeat(32)}`;
  const missing = `custom-${"2".repeat(32)}`;
  const list = vi.fn().mockResolvedValue([{ id, name: "Company research" }]);
  render(<TriggerCard trigger={trigger({ tools: [
    { name: "kis_read", provider: "koreainvestment.market-data" },
    { name: "dart_financials", provider: "opendart.disclosures" },
    { name: "worldbank_series", provider: "world-bank.indicators" },
    { name: "defillama_read", provider: "defillama.tvl" },
    { name: `mcp__${id}__read_company`, provider: id },
    { name: `mcp__${missing}__read_other`, provider: missing },
  ] })} bridge={bridge({ customConnectionList: list })} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  const row = await screen.findByText(/Read company \(Company research\)/);
  for (const expected of ["Market data", "OpenDART", "World Bank", "DefiLlama", "Read other"]) {
    expect(row).toHaveTextContent(expected);
  }
  expect(row).not.toHaveTextContent(/custom-|opendart\.disclosures|world-bank\.indicators|defillama\.tvl/);
});

it("explains why a previously reviewed proposal has expired", async () => {
  render(<TriggerCard trigger={trigger({ expires_at_ms: 1 })} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeDisabled();
  expect(screen.getByText(i18n.t("briefings:standing.expired"))).toBeVisible();
});

it("labels checks with a missing replay baseline and hides empty scores", () => {
  const test = trigger().proposal_test!;
  const skipped = { date: "2026-11-24", previous: "met", next: "no_data" } as const;
  const card = (scores: SavedScores) => <TriggerCard
    trigger={trigger({ state: "update_proposed", approved, pending: {
      version: 4, sha256: "cd".repeat(32), test: { ...test, scores },
    } })} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} />;
  const { rerender } = render(card({ baseline, previous_met: 0, next_met: 0, compared: 0, days: [skipped] }));
  expect(screen.getByText("1 stored check is not comparable.")).toBeVisible();
  expect(screen.queryByText(/approved version was met/)).toBeNull();
  rerender(card({
    baseline, previous_met: 1, next_met: 1, compared: 1,
    days: [skipped, { date: "2026-11-23", previous: "met", next: "met" }],
  }));
  expect(screen.getByText("1 stored check is not comparable.")).toBeVisible();
  expect(screen.getByText(/The approved version was met 1 times; the new one 1, of 1 stored checks/)).toBeVisible();
});

it("hides pooled scores, scores for another approved pin, and scores after approval", () => {
  const test = trigger().proposal_test!;
  const { baseline: _baseline, ...unscoped } = reviewedScores;
  const pending = (scores: SavedScores) => ({
    version: 4, sha256: "cd".repeat(32), test: { ...test, scores },
  });
  const card = (check: TaskTrigger) => <TriggerCard trigger={check} bridge={bridge()}
    loupistId="desk" taskId="task" schedule={schedule} revision={7} />;
  const { rerender } = render(card(trigger({
    approved, state: "update_proposed", pending: pending(unscoped),
  })));
  expect(screen.queryByText(/approved version was met/)).toBeNull();
  rerender(card(trigger({
    approved, state: "update_proposed", pending: pending({ ...unscoped, baseline: { ...baseline, sha256: "ef".repeat(32) } }),
  })));
  expect(screen.queryByText(/approved version was met/)).toBeNull();
  rerender(card(trigger({ approved, state: "on" })));
  expect(screen.queryByText(/approved version was met/)).toBeNull();
});

it("clears the reviewed code when the displayed version changes and binds approval to the new revision", async () => {
  const user = userEvent.setup();
  const approve = vi.fn().mockResolvedValue({ id: "task" });
  const api = bridge({ scheduledTriggerApprove: approve }, "proposal", 8);
  const card = (version: number, revision: number) => <TriggerCard
    trigger={trigger({ script: { name: "price-band", version, sha256: "ab".repeat(32) } })}
    bridge={api} loupistId="desk" taskId="task" schedule={schedule} revision={revision}
  />;
  const { rerender } = render(card(2, 7));
  await user.click(screen.getByRole("button", { name: "View code" }));
  expect(await screen.findByText(/import loupist/)).toBeVisible();
  rerender(card(3, 8));
  expect(screen.queryByText(/import loupist/)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Turn on" }));
  expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    loupist_id: "desk", task_id: "task", expected_revision: 8, version: 3, sha256: "ab".repeat(32),
  }));
});

it("requires a successful dry run for the pending arguments and providers before enabling approval", async () => {
  const pending = { version: 4, sha256: "cd".repeat(32) };
  const api = bridge({}, "triggerUpdate");
  const { rerender } = render(<TriggerCard trigger={trigger({ state: "update_proposed", pending })} bridge={api} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  expect(await screen.findByRole("button", { name: "Update to v4" })).toBeDisabled();
  rerender(<TriggerCard trigger={trigger({ state: "update_proposed", pending: {
    ...pending, test: trigger().proposal_test,
    configuration: { fire_once: false, summary: "Check for an eight percent move", args: { band_percent: 8 }, tools: [{ name: "price", provider: "yfinance" }], reads_per_check: 1 },
  } })} bridge={bridge({}, "triggerUpdate", 8)} loupistId="desk" taskId="task" schedule={schedule} revision={8} />);
  expect(screen.getByText("Check for an eight percent move")).toBeVisible();
  expect(screen.queryByText("Prices outside a 5 percent band")).not.toBeInTheDocument();
  expect(screen.getByText("Band percent")).toBeVisible();
  expect(screen.getByText("Band percent").closest("div")).toHaveTextContent("8");
  expect(screen.queryByText("8", { selector: "code" })).toBeNull();
  expect(screen.getByText("Price (Yahoo Finance)")).toBeVisible();
  expect(await screen.findByRole("button", { name: "Update to v4" })).toBeEnabled();
});

it("shows the when-met line, hides instructions, names assets, and lists met days", async () => {
  const user = userEvent.setup();
  render(<TriggerCard trigger={trigger({
    when_met_summary: "Tell me the move.",
    args: { asset_ids: ["asset-1", "gone"], band_percent: 5 },
    proposal_test: {
      ...trigger().proposal_test!,
      days: [
        { date: "2026-11-12", outcome: "met", reading: "Northwind +6.2%" },
        { date: "2026-11-13", outcome: "not_met", reading: "inside the band" },
      ],
    },
  })} bridge={bridge({ assetsList: async () => [{ assetId: "asset-1", name: "Northwind" }] as never })}
    loupistId="desk" taskId="task" schedule={schedule} revision={7} prompt="Report the move in full." />);
  expect(screen.getByText("Tell me the move.")).toBeVisible();
  expect(screen.queryByText("Report the move in full.")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Show instructions" }));
  expect(screen.getByText("Report the move in full.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Hide instructions" })).toHaveAttribute("aria-expanded", "true");
  const assetsList = await screen.findByRole("list", { name: "Assets" });
  expect(within(assetsList).getByText("Northwind")).toBeVisible();
  expect(within(assetsList).getByText("Removed asset")).toBeVisible();
  const days = screen.getByRole("list", { name: "Days the check would have been met" });
  expect(within(days).getByText("Northwind +6.2%")).toBeVisible();
  expect(within(days).getByText("2026-11-12")).toBeVisible();
  expect(within(days).queryByText("inside the band")).toBeNull();
});

it("uses a preset line or one generic line when the trigger was saved without one", () => {
  const card = (patch: Partial<TaskTrigger>, preset?: "price-move") => <TriggerCard
    trigger={trigger(patch)} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} preset={preset} />;
  const { rerender } = render(card({}, "price-move"));
  expect(screen.getByText("You are told the move, both prices and their dates, and what is reported about why.")).toBeVisible();
  rerender(card({ when_met_summary: "schedule.preset.priceMove.whenMet" }));
  expect(screen.getByText("You are told the move, both prices and their dates, and what is reported about why.")).toBeVisible();
  rerender(card({}));
  expect(screen.getByText("You are told when the check is met.")).toBeVisible();
});

it("toggles view code to hide code", async () => {
  const user = userEvent.setup();
  const get = vi.fn(async (request: { version?: number | null }) => ({ code: "import loupist\n", summary: "Prices", version: request.version ?? 3, sha256: "ab".repeat(32), task: {} as never }));
  render(<TriggerCard trigger={trigger()} bridge={bridge({ scheduledTriggerGet: get as LoupistBridge["scheduledTriggerGet"] })} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  await user.click(screen.getByRole("button", { name: "View code" }));
  expect(await screen.findByText(/import loupist/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Hide code" })).toHaveAttribute("aria-expanded", "true");
  await user.click(screen.getByRole("button", { name: "Hide code" }));
  expect(screen.queryByText(/import loupist/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "View code" })).toBeVisible();
  expect(get).toHaveBeenCalledOnce();
});

it("requests a test only for the displayed pending revision and hash", async () => {
  const user = userEvent.setup();
  const testNow = vi.fn().mockRejectedValue(new Error("The check proposal changed"));
  const pending = { version: 4, sha256: "cd".repeat(32) };
  render(<TriggerCard trigger={trigger({ state: "update_proposed", pending })} bridge={bridge({ scheduledTriggerTest: testNow }, "triggerUpdate")}
    loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  await act(async () => {});
  await user.click(screen.getByRole("button", { name: "Test now" }));
  expect(testNow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loupist_id: "desk", task_id: "task", expected_revision: 7, ...pending }));
  expect(await screen.findByRole("alert")).toBeVisible();
});

it("projects daily reads from the live check cost and cadence", () => {
  render(<TriggerCard trigger={trigger()} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  expect(screen.getByText("About 128 data reads a day")).toBeVisible();
});

it("counts only eligible slots before expiry and displays the host recurring limit", () => {
  const now = Date.parse("2026-12-10T15:14:00+09:00");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const check = trigger({ expires_at_ms: now + 16 * 60_000, reads_per_check: 2,
      active_hours: { days: [4], start: "09:00", end: "15:25", timezone: "Asia/Seoul" } });
    const props = { trigger: check, bridge: bridge(), loupistId: "desk", taskId: "task", revision: 7 };
    const view = render(<TriggerCard {...props} schedule={{ kind: "interval", every_minutes: 5 }} />);
    expect(screen.getByText("About 4 data reads until expiry")).toBeVisible();
    expect(screen.getByText(i18n.t("briefings:schedule.check.dailyRunLimit", { count: 12 }))).toBeVisible();
    view.rerender(<TriggerCard {...props} schedule={{ kind: "daily", timezone: "Asia/Seoul", hour: 16, minute: 0 }} />);
    expect(screen.getByText("About 0 data reads until expiry")).toBeVisible();
  } finally {
    clock.mockRestore();
  }
});

it("shows reads for each run day without multiplying by the scheduled weekdays", () => {
  render(<TriggerCard trigger={trigger({ reads_per_check: 2 })} bridge={bridge()}
    loupistId="desk" taskId="task"
    schedule={{ kind: "weekly", days: [1, 2, 3, 4, 5], hour: 9, minute: 0, timezone: "UTC" }}
    revision={7} />);
  expect(screen.getByText("About 2 data reads per run day")).toBeVisible();
});

it("uses the full active interval window on its run day", () => {
  render(<TriggerCard trigger={trigger({ reads_per_check: 2, active_hours: {
    days: [1], start: "09:00", end: "17:00", timezone: "UTC",
  } })} bridge={bridge()} loupistId="desk" taskId="task"
    schedule={{ kind: "interval", every_minutes: 60 }} revision={7} />);
  expect(screen.getByText("About 16 data reads per run day")).toBeVisible();
});

it("shows the stopped banner with a structured error alone", () => {
  const last = { at_ms: 1, scheduled_for_ms: 1, outcome: "error" as const, reading: "", evidence: {}, version: 2,
    sha256: baseline.sha256, reads: 0, coalesced: false, ledger: [], error_code: { kind: "incomplete" as const } };
  render(<TriggerCard trigger={trigger({ state: "failing", last })} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  expect(screen.getByText(/did not complete/i)).toBeVisible();
});

it("shows a failing check and a result that is only the reading", () => {
  render(<TriggerCard trigger={trigger({ state: "failing", last: { at_ms: 1, scheduled_for_ms: 1, outcome: "error", reading: "", evidence: {}, version: 2, sha256: "ab".repeat(32), reads: 0, error: "NameError: points", coalesced: false, ledger: [] }, approved_versions: [{ version: 2, sha256: "aa".repeat(32), at_ms: 1 }, { version: 3, sha256: "ab".repeat(32), at_ms: 2 }] })} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  expect(screen.getByText(/stopped working: NameError: points/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Go back" })).toBeVisible();
  const message: ChatMessage = {
    id: "delivery", role: "assistant", status: "complete", created_at: new Date().toISOString(),
    content: "Northwind fell 7.4%.",
    delivery: {
      run_id: "run", task_id: "task", task_title: "Price moves", task_kind: "custom", status: "running",
      schedule: null, run_thread_id: null, finished_at_ms: Date.now(),
      trigger: { reading: "Northwind −7.4%", as_of: "2026-11-24", sources: ["price"], checked_at_ms: Date.now(), explained: false, reason: "No AI account is connected.", coalesced: true },
    },
  };
  render(<ThreadDelivery message={message} loupistName="Research" />);
  expect(screen.getByText(/From your check: Northwind.* · price/)).toBeVisible();
  expect(screen.getByText(/No explanation/)).toBeVisible();
  expect(screen.getByText(/after Loupist was closed/)).toBeVisible();
});

it("explains why Turn on is disabled, promotes Test now, and shows progress while testing", async () => {
  const user = userEvent.setup();
  let finishTest!: (value: Awaited<ReturnType<LoupistBridge["scheduledTriggerTest"]>>) => void;
  const testNow = vi.fn(() => new Promise<Awaited<ReturnType<LoupistBridge["scheduledTriggerTest"]>>>(resolve => { finishTest = resolve; }));
  const { rerender } = render(<TriggerCard
    trigger={trigger({ proposal_test: undefined })}
    bridge={bridge({ scheduledTriggerTest: testNow })}
    loupistId="desk" taskId="task" schedule={schedule} revision={7}
  />);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("Run Test now first to check recent data, then turn it on.");
  const testButton = screen.getByRole("button", { name: "Test now" });
  expect(testButton).toHaveAttribute("data-variant", "outline");

  await user.click(testButton);
  expect(screen.getByRole("status")).toHaveTextContent("Testing on recent data… This can take up to a minute.");
  expect(testButton.querySelector("[data-slot='spinner']")).not.toBeNull();
  finishTest({ at_ms: 1, scheduled_for_ms: 1, outcome: "not_met", reading: "Inside band", evidence: {}, version: 3, sha256: "ab".repeat(32), reads: 1, coalesced: false, ledger: [] });
  expect(await screen.findByText("Inside band")).toBeVisible();

  rerender(<TriggerCard
    trigger={trigger({ proposal_test: { ...trigger().proposal_test!, error: "NameError" } })}
    bridge={bridge()}
    loupistId="desk" taskId="task" schedule={schedule} revision={7}
  />);
  expect(await screen.findByText("Fix the check in Bot or test again before turning it on.")).toBeVisible();
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeDisabled();
});

it("omits empty Reads and inapplicable band_percent on Fact changes, and localizes Band percent in Korean", async () => {
  const factCheck = trigger({
    fire_once: false, script: { name: "world-change", version: 1, sha256: "ab".repeat(32) },
    summary: "Fact changes",
    tools: [],
    args: { asset_ids: ["asset-1"], band_percent: 5 },
    reads_per_check: 0,
    proposal_test: undefined,
  });
  const view = render(
    <TriggerCard
      trigger={factCheck}
      bridge={bridge({ assetsList: async () => [{ assetId: "asset-1", name: "Samsung Electronics" }] as never })}
      loupistId="desk"
      taskId="task-fact"
      schedule={schedule}
      revision={1}
      preset="fact-changes"
    />,
  );
  const assetsList = await screen.findByRole("list", { name: "Assets" });
  expect(within(assetsList).getByText("Samsung Electronics")).toBeVisible();
  expect(screen.queryByText("Band percent")).toBeNull();
  expect(screen.queryByText("Reads")).toBeNull();
  expect(screen.queryByText("—")).toBeNull();
  view.unmount();

  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    render(
      <TriggerCard
        trigger={trigger({ tools: [], reads_per_check: 0, args: { band_percent: 5 } })}
        bridge={bridge()}
        loupistId="desk"
        taskId="task-ko"
        schedule={schedule}
        revision={1}
        preset="price-move"
      />,
    );
    expect(screen.getByText("변동 폭 기준")).toBeVisible();
    expect(screen.getByText("변동 폭 기준").closest("div")).toHaveTextContent("5%");
    expect(screen.queryByText("읽는 것")).toBeNull();
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("shows a host refusal and repair hint for a failed legacy reading without projecting reads", async () => {
  const dry = { ...trigger().proposal_test!, today_outcome: "error" as const, error: "", today_reading: "",
    error_code: { kind: "refused_tool" as const, tool: "web_fetch" }, unreplayed: 20 };
  render(<TriggerCard trigger={trigger({ proposal_test: dry })} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeDisabled();
  expect(screen.getByText(/cannot read web_fetch/)).toBeVisible();
  expect(screen.getByText(/Fix the check in Bot/)).toBeVisible();
  expect(screen.queryByText(/could not be replayed|data reads a day|\(\)/)).toBeNull();
});

it.each(["ko", "en", "en-XA"])("formats live baseline parameters and enables a one-shot check in %s", async language => {
  const previous = i18n.language;
  try {
    await i18n.changeLanguage(language);
    const dry = { ...trigger().proposal_test!, today_reading: "  ", days: [], fired_on: [], replayed: 0, unreplayed: 0, replay_mode: "live_only" as const };
    const check = trigger({ fire_once: true, proposal_test: dry, args: { baseline: 187000, pct: 2, day: "2026-12-10" },
      arg_schema: { baseline: { label: "Basis", format: "currency", currency: "KRW" } } });
    const { container } = render(<TriggerCard trigger={check} bridge={bridge()} loupistId="desk" taskId="task" schedule={schedule} revision={7} />);
    expect(await screen.findByRole("button", { name: i18n.t("briefings:schedule.turnOn") })).toBeEnabled();
    expect(screen.getByText("Basis").closest("div")).toHaveTextContent(language === "ko" ? "187,000원" : "₩187,000");
    expect(screen.getByText("2%")).toBeVisible();
    expect(container).toHaveTextContent(i18n.t("briefings:schedule.check.liveOnly"));
    expect(container).toHaveTextContent(i18n.t("briefings:schedule.check.onceAndStop"));
    expect(container).not.toHaveTextContent("()");
  } finally {
    await i18n.changeLanguage(previous);
  }
});
