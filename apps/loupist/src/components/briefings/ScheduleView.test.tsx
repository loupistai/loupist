import { installTasks } from "../../test/attention";
import { chooseSelectOption } from "@/test/selectOption";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../../i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { commandError } from "../../bridge/mock/commandError";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import type { TaskTrigger, TriggerEvaluation } from "../../contracts/generated";
import type { KnowledgeMap } from "../../contracts/knowledge";
import type { ChatMessage, LoupistWorkspace, ScheduledRun, ScheduledTask, ScheduledTaskListItem } from "@/types";
import { OpenProvider } from "../navigation/Open";
import { scheduledModelSettings } from "./scheduledPresentation";
import { inboxItemOf, ScheduleView } from "./ScheduleView";

const loupist = MOCK_LOUPISTS[0]!;
const running: ScheduledRun = {
  quiet: false,
  briefing_context: null, kind: "custom", summary: "", read_at_ms: null, message_id: null, skipped_tools: [], id: "run-row", task_id: "task-1",
  loupist_id: loupist.id, task_revision: 1, task_title: "Chip news", thread_id: "chat-run", run_id: "run-1", scheduled_for_ms: 0,
  started_at_ms: Date.now(), finished_at_ms: null, status: "running", error: null,
};
const task = (latest: ScheduledRun) => ({
  id: "task-1", loupist_id: loupist.id, kind: "custom", title: "Chip news", revision: 1, status: "active", awaiting_confirmation: false,
  next_run_at_ms: null, last_run_at_ms: latest.started_at_ms, created_at_ms: 0, updated_at_ms: 0, last_error: null, session_thread_id: null,
  schedule: { kind: "once", at_ms: 0 }, latest_run: latest,
}) as unknown as ScheduledTaskListItem;

it("distinguishes inherited, explicit and unresolved supported run controls", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const selection = (await bridge.modelCatalogGet()).default_selection!;
  const row = { ...task(running), model_selection: selection, thinking_level: "", run_options: {} };
  const inherited = scheduledModelSettings(row);
  expect(inherited).toContain("Reasoning: Medium (default)");
  expect(inherited).toContain("Speed: Standard (default)");
  expect(scheduledModelSettings({ ...row, thinking_level: selection.thinking_level ?? "", run_options: selection.run_options })).toContain("Speed: Standard");
  expect(scheduledModelSettings({ ...row, model_selection: { ...selection, run_options: { performance: "retired" } } })).toContain("Speed: Unknown");
  expect(scheduledModelSettings({ ...row, model_selection: { ...selection, run_controls: [], thinking_levels: [] } })).toHaveLength(1);
});

it.each([
  ["en", "Morning overnight summary", "Daily morning summary of overnight changes for followed assets.", "Add daily schedule", "Ask Bot to schedule or learn", "Daily at 8:00 AM"],
  ["ko", "아침 밤새 변화 요약", "매일 아침 관심자산 밤새 변화 요약", "매일 예약 추가", "봇에게 예약·자동 학습 맡기기", "매일 오전 8:00"],
] as const)("creates a regular daily schedule from the morning starter in %s", async (language, title, description, add, askTitle, cadence) => {
  await i18n.changeLanguage(language);
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const config = await bridge.configRead({ scope: { kind: "global" } });
  await bridge.configUpdate({ scope: config.scope, expectedRevision: config.revision, set: { appearance: { language } }, unset: [] });
  const request = { loupistId: loupist.id, preset: "morning-summary" } as const;
  const fromPreset = vi.spyOn(bridge, "scheduledTaskFromPreset");
  const runNow = vi.spyOn(bridge, "scheduledTaskRunNow");
  const view = render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} onAskHome={vi.fn()} />);
  try {
    const button = await screen.findByRole("button", { name: add });
    expect(button).toHaveAttribute("data-schedule-morning-starter");
    expect(screen.getAllByRole("heading", { level: 3 }).map(heading => heading.textContent)).toEqual([title, askTitle]);
    expect(screen.getByText(description)).toBeVisible();
    expect(screen.queryByText(/built in|morning briefing|evening briefing|기본 제공|아침 브리핑|저녁 브리핑/i)).toBeNull();

    await user.click(button);
    const row = await screen.findByRole("button", { name: new RegExp(title) });
    expect(row).toHaveTextContent(cadence);
    expect(fromPreset).toHaveBeenCalledExactlyOnceWith(request);
    const [saved] = await bridge.scheduledTasksList({ loupist_id: loupist.id });
    expect(saved).toMatchObject({
      kind: "custom", status: "active", preset: "morning-summary", awaiting_confirmation: false,
      target: { kind: "new_chat" }, subjects: [], report: "every_run", latest_run: null,
      schedule: { kind: "daily", hour: 8, minute: 0 },
    });
    expect(saved?.prompt).toContain(`Answer in ${language}.`);
    expect(runNow).not.toHaveBeenCalled();
    expect((await bridge.scheduledTaskFromPreset(request)).id).toBe(saved!.id);
    expect(await bridge.scheduledTasksList({ loupist_id: loupist.id })).toHaveLength(1);
  } finally {
    view.unmount();
    await i18n.changeLanguage("en");
  }
});

it("shows both legacy editions as ordinary research and lets the user manage a legacy row", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const morning = await bridge.installLegacyBriefing(loupist.id);
  bridge.installScheduledTask({ ...morning, id: "saved-evening", title: "Evening briefing", edition: "evening" });
  const deleteTask = vi.spyOn(bridge, "scheduledTaskDelete");
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);

  const row = await screen.findByRole("button", { name: /^Briefing / });
  expect(screen.getByRole("button", { name: /^Evening briefing / })).toBeVisible();
  expect(screen.getByRole("heading", { name: /^Scheduled research/ })).toBeVisible();
  expect(screen.queryByRole("heading", { name: /^Briefings/ })).toBeNull();
  expect(screen.queryByText("Built in")).toBeNull();
  expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();

  await user.click(row);
  const detail = await screen.findByRole("article", { name: "Briefing" });
  expect(within(detail).getByRole("button", { name: "Run now" })).toBeEnabled();
  expect(within(detail).getByRole("combobox", { name: "Posts to" })).toHaveTextContent("Bot");
  await user.click(within(detail).getByRole("button", { name: "Pause" }));
  expect(await within(detail).findByRole("button", { name: "Resume" })).toBeEnabled();
  await user.click(within(detail).getByRole("button", { name: "More actions for Briefing" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
  await user.click(within(await screen.findByRole("dialog", { name: "Delete “Briefing”?" })).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByRole("article", { name: "Briefing" })).toBeNull());
  expect(deleteTask).toHaveBeenCalledExactlyOnceWith({ loupist_id: loupist.id, task_id: morning.id, expected_revision: morning.revision + 1 });
  expect(await bridge.scheduledTaskGet({ loupist_id: loupist.id, task_id: morning.id })).toBeNull();
});

it("uses the Korean Track daily title in the schedule list and details", async () => {
  await i18n.changeLanguage("ko");
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const asset = bridge.assets.installAsset({ name: "삼성전자" });
  const daily = await bridge.scheduledTaskFromPreset({ loupistId: loupist.id, preset: "asset-daily", subject: { asset: asset.assetId } });
  installTasks(bridge, [{ ...daily, latest_run: null }]);
  const view = render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
  try {
    const title = "삼성전자 일일 추적";
    await userEvent.setup().click(await screen.findByRole("button", { name: new RegExp(title) }));
    expect(within(await screen.findByRole("article", { name: title })).getByRole("heading", { name: title })).toBeVisible();
    expect(screen.queryByText(daily.title)).toBeNull();
  } finally {
    view.unmount();
    await i18n.changeLanguage("en");
  }
});

it("lists an unreadable task in the default filter without offering task controls", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const unreadable: ScheduledTaskListItem = { ...task(running), id: "damaged-check", prompt: "", status: "paused", last_error: "unreadable_task", latest_run: null };
  installTasks(bridge, [task(running), unreadable]);
  const history = vi.spyOn(bridge, "scheduledTaskRuns");
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" initialTaskId={unreadable.id} open={vi.fn()} onOpenChat={vi.fn()} />);

  const row = (await screen.findByText("Unreadable scheduled task")).closest("li")!;
  expect(row).toHaveTextContent("damaged-check");
  expect(within(row).queryByRole("button")).toBeNull();
  expect(await screen.findByRole("button", { name: /Chip news/ })).toBeVisible();
  expect(history).not.toHaveBeenCalled();
});

it("shows check evaluations when no model run has started", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const evaluation = {
    at_ms: Date.parse("2026-11-25T14:30:00Z"), outcome: "not_met", reading: "No asset beyond the band",
  } as TriggerEvaluation;
  const previous = { ...evaluation, at_ms: evaluation.at_ms - 60000, outcome: "stale", reading: "" } satisfies TriggerEvaluation;
  const trigger = {
    fire_once: false, script: { name: "price-band", version: 1, sha256: "fixture" },
    state: "on", summary: "Price band", tools: [], args: {}, reads_per_check: 0, approved_versions: [],
    last: evaluation, evaluations: [],
  } as unknown as TaskTrigger;
  installTasks(bridge, [{ ...task(running), trigger, latest_run: null }]);
  const evaluations = vi.spyOn(bridge, "scheduledTriggerEvaluations").mockResolvedValue([evaluation, previous]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([]);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" initialTaskId="task-1" open={vi.fn()} onOpenChat={vi.fn()} />);

  const history = await screen.findByRole("list", { name: "Check history" });
  expect(within(history).getAllByRole("listitem")).toHaveLength(2);
  expect(within(history).getByText("Not met")).toBeVisible();
  expect(within(history).getByText("No asset beyond the band")).toBeVisible();
  expect(within(history).getByText("Stale data")).toBeVisible();
  expect(evaluations).toHaveBeenCalledWith({ loupist_id: loupist.id, task_id: "task-1" });
  expect(screen.queryByText("No runs yet.")).toBeNull();
});

it("shows the answer of a run left open while it runs once the run finishes", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  let run = running;
  installTasks(bridge, [task(run)]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockImplementation(async () => [run]);
  const answer: ChatMessage = { id: "answer-1", role: "assistant", status: "complete", content: "Chip demand held up this week.", created_at: new Date().toISOString() };
  const workspace = await bridge.loupistSelect(loupist.id);
  vi.spyOn(bridge, "loupistSelect").mockImplementation(async () => ({ ...workspace, threads: [{ ...workspace.threads[0]!, id: "chat-run", home: false, messages: [answer] }] }) as LoupistWorkspace);
  const markRead = vi.spyOn(bridge, "inboxMarkRead");
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);

  const runningSection = await screen.findByRole("region", { name: "Running now" });
  await user.click(within(runningSection).getByRole("button", { name: "Open" }));
  expect(await screen.findByText("Running this research…", { selector: "p" })).toBeVisible();

  run = { ...running, status: "succeeded", memory_save_skip: "deadline", message_id: answer.id, finished_at_ms: Date.now(), summary: "Chip demand held up this week.",
    discarded_memory_items: [{ kind: "note", title: "Weekly chip demand" }],
  };
  await act(async () => { installTasks(bridge, [task(run)]); });
  expect(await screen.findByText("Chip demand held up this week.", { selector: ".message-content p" })).toBeVisible();
  expect(screen.getByText("Not saved to Memory: another conversation was still running after 10 minutes.")).toBeVisible();
  expect(screen.getByText("Anything this answer says it saved or filed was not kept.")).toBeVisible();
  expect(screen.getByRole("list", { name: "Not kept" })).toHaveTextContent("Weekly chip demand");
  const reader = document.querySelector(".briefings-reader")!;
  expect(reader.querySelector("header")).toHaveTextContent(loupist.name);
  expect(reader.querySelector(".message-meta time")).toBeNull();
  expect(reader.querySelector(".message-meta")?.textContent ?? "").not.toContain(loupist.name);
  // Read once it has been on screen for a second.
  await vi.waitFor(() => expect(markRead).toHaveBeenCalledWith({ loupistId: loupist.id, runIds: ["run-1"] }), { timeout: 2_000 });
});

it("keeps the saved-source receipt on a briefing that is not a learning run", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = {
    ...running, status: "succeeded", finished_at_ms: Date.now(), summary: "Chip demand held.", message_id: "answer-saved",
  };
  installTasks(bridge, [task(finished)]);
  const answer: ChatMessage = {
    id: "answer-saved", role: "assistant", status: "complete", content: "Chip demand held.", created_at: new Date().toISOString(),
    memory_update: { status: "applied", commitId: "saved", changes: [
      { recordId: "source-1", kind: "Source", operation: "create", title: "Filing excerpt", knowledge: { kind: "source", recordId: "source-record", revisionId: "source-v1", objectId: "source-1" }, lesson: "Captured.", basis: "Filing", futureUse: "Later." },
    ] },
  };
  const workspace = await bridge.loupistSelect(loupist.id);
  vi.spyOn(bridge, "loupistSelect").mockImplementation(async () => ({ ...workspace, threads: [{ ...workspace.threads[0]!, id: "chat-run", home: false, messages: [answer] }] }) as LoupistWorkspace);
  const view = render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRun={finished} initialRunId={finished.run_id} />);

  const receipt = await screen.findByRole("navigation", { name: "What this answer used and saved" });
  expect(receipt).toHaveTextContent("Memory · 1 learned");
  expect(screen.queryByText(/^Learned /)).toBeNull();
  expect(document.querySelector(".schedule-learned")).toBeNull();
  await user.click(within(receipt).getByRole("button", { name: "Memory · 1 learned" }));
  expect(screen.getByRole("navigation", { name: "What this answer used and saved" })).toHaveTextContent("Saved 1 source");

  view.unmount();
  const learning: ScheduledRun = { ...finished, kind: "learning" };
  installTasks(bridge, [{ ...task(learning), kind: "learning" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "memoryLearned").mockResolvedValue([]);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRun={learning} initialRunId={learning.run_id} />);
  expect(await screen.findByText("Chip demand held.", { selector: ".message-content p" })).toBeVisible();
  expect(screen.queryByText(/Memory ·/)).toBeNull();
  expect(screen.queryByText("Saved 1 source")).toBeNull();
  expect(document.querySelector(".schedule-learned")).toBeNull();
});

it("labels a task's prompt in its detail, and hides one that only repeats the title", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, status: "succeeded", finished_at_ms: Date.now() };
  const same = { ...task(finished), prompt: "Chip news" } as ScheduledTaskListItem;
  const asked = { ...task(finished), id: "task-2", title: "Morning review", model_profile_id: "", model_selection: (await bridge.modelCatalogGet()).default_selection, prompt: "Summarize new Hanul Precision filings." } as ScheduledTaskListItem;
  installTasks(bridge, [same, asked]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([]);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);

  await user.click(await screen.findByRole("button", { name: /Morning review/ }));
  const detail = await screen.findByRole("article", { name: "Morning review" });
  expect(within(detail.querySelector<HTMLElement>('[data-schedule-model-row="model"]')!).getByText("Auto (GPT-5.6 Luna)")).toBeVisible();
  expect(within(detail.querySelector<HTMLElement>('[data-schedule-model-row="effort"]')!).getByText(/default/)).toBeVisible();
  expect(within(detail).queryByText("Built in")).toBeNull();
  expect(within(detail).getByRole("heading", { level: 3, name: "Prompt" })).toBeVisible();
  expect(within(detail).getByText("Summarize new Hanul Precision filings.")).toBeVisible();

  await user.click(await screen.findByRole("button", { name: /^Chip news/ }));
  const repeated = await screen.findByRole("article", { name: "Chip news" });
  expect(within(repeated).queryByRole("heading", { name: "Prompt" })).toBeNull();
  expect(within(repeated).getAllByText("Chip news")).toHaveLength(1);
});

it("lists no Watching item and names a briefing's followed tickers by their saved names", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  bridge.assets.installAsset({ name: "NVIDIA", ticker: "NVDA", exchange: "US", figi: "BBG000BBJQV0" });
  const briefing: ScheduledRun = {
    ...running, kind: "briefing", task_id: "briefing", task_title: "Briefings", status: "succeeded", finished_at_ms: Date.now(), thread_id: null, summary: "A quiet day.",
    skipped_tools: [{ name: "FRED", reason: "keychain_permission_required" }],
    briefing_context: { symbols: ["NVDA", "TSM"], principlesChecked: 0, newFacts: 0, disputedEntityIds: [], changed: { names: 0, relations: 0, conflicts: 0, rows: [] }, ahead: [] },
  };
  installTasks(bridge, [{ ...task(briefing), id: "briefing", kind: "briefing", title: "Briefings" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(briefing));
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-1" />);

  expect(await screen.findByText("NVIDIA · TSM")).toBeVisible();
  expect(screen.getByText("A quiet day.", { selector: "p" })).toBeVisible();
  expect(screen.getByText("Not used: FRED (macOS permission needed for the saved key)")).toBeVisible();
  expect(screen.queryByRole("list", { name: "Watching" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Watching/ })).toBeNull();
});

it("names a changed relationship's relation in the interface language", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const map = {
    nodes: [
      { id: "tesla", label: "Tesla, Inc.", localNames: ["테슬라"], kind: "entity", entityKind: "Organization", degree: 1, watched: false },
      { id: "nasdaq", label: "Nasdaq Global Select Market", kind: "entity", entityKind: "Organization", degree: 1, watched: false },
    ],
    edges: [{ id: "c1", kind: "claim", source: "tesla", target: "nasdaq", relation: "LISTS_ON", status: "active" }],
    counts: {}, unmatchedWatchlist: [], worldRevisionId: "rev", generatedAtMs: 0,
  } as unknown as KnowledgeMap;
  vi.spyOn(bridge, "knowledgeMap").mockResolvedValue(map);
  const briefing: ScheduledRun = {
    ...running, kind: "briefing", task_id: "briefing", task_title: "Briefings", status: "succeeded", finished_at_ms: Date.now(), thread_id: null, summary: "A quiet day.",
    briefing_context: { symbols: [], principlesChecked: 0, newFacts: 0, disputedEntityIds: [], changed: { names: 0, relations: 1, conflicts: 0, rows: [{ kind: "claim_added", subjectId: "c1", summary: "Tesla, Inc. lists on Nasdaq" }] }, ahead: [] },
  };
  installTasks(bridge, [{ ...task(briefing), id: "briefing", kind: "briefing", title: "Briefings" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(briefing));
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-1" />);
  expect(await screen.findByText("Tesla, Inc. → Nasdaq Global Select Market (lists on)")).toBeVisible();
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(await screen.findByText("테슬라 → Nasdaq Global Select Market (상장 거래소)")).toBeVisible();
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("tries a failed run again by running its task now, then shows that task", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const failed: ScheduledRun = { ...running, status: "failed", finished_at_ms: Date.now(), error: "connect ECONNREFUSED", thread_id: null };
  installTasks(bridge, [task(failed)]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([failed]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(failed));
  const runNow = vi.spyOn(bridge, "scheduledTaskRunNow").mockResolvedValue(undefined as never);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-1" />);

  // Reloading would show the same failure; the failure offers running the task once more.
  const failure = await screen.findByRole("alert");
  expect(within(failure).queryByRole("button", { name: "Try again" })).toBeNull();
  await user.click(within(failure).getByRole("button", { name: "Run now" }));
  expect(runNow).toHaveBeenCalledWith({ loupist_id: loupist.id, task_id: "task-1" });
  expect(await screen.findByRole("article", { name: "Chip news" })).toBeVisible();
});

it("shows the hold on a refused rerun and never overrides it", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const failed: ScheduledRun = { ...running, status: "failed", finished_at_ms: Date.now(), error: "connect ECONNREFUSED", thread_id: null };
  installTasks(bridge, [task(failed)]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([failed]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(failed));
  const hold = { reason: "allowance" as const, local_day: "2026-11-25", provider: null };
  const runNow = vi.spyOn(bridge, "scheduledTaskRunNow").mockImplementation(async request => {
    if (!request.confirm) throw commandError("conflict", "Run now needs confirmation because background work is held.", { action: "ask_first", hold });
    return failed;
  });
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-1" />);

  const failure = await screen.findByRole("alert");
  await user.click(within(failure).getByRole("button", { name: "Run now" }));
  expect(await within(failure).findByText("Waiting for tomorrow's allowance")).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(runNow).toHaveBeenCalledExactlyOnceWith({ loupist_id: loupist.id, task_id: "task-1" });
});

it("opens Bot from the unified Schedule list header", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, status: "succeeded", finished_at_ms: Date.now() };
  installTasks(bridge, [task(finished)]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([]);
  const onAskHome = vi.fn();
  const { container } = render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} onAskHome={onAskHome} />);
  await screen.findByRole("button", { name: /Chip news/ });
  expect(container.querySelector(".schedule-footer")).toBeNull();
  expect(container.querySelector(".schedule-header")).toBeNull();
  const header = container.querySelector<HTMLElement>(".schedule-list-header")!;
  await user.click(within(header).getByRole("button", { name: "New schedule" }));
  expect(onAskHome).toHaveBeenCalledExactlyOnceWith("");
});

it("words a failed run by its task's kind, and an unknown failure by its title and Details alone", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const failed: ScheduledRun = { ...running, status: "failed", finished_at_ms: Date.now(), error: "An unexpected execution error", thread_id: null };
  installTasks(bridge, [task(failed)]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([failed]);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);

  await user.click(await screen.findByRole("button", { name: /Chip news/ }));
  const detail = await screen.findByRole("article", { name: "Chip news" });
  expect(within(detail).getByRole("status")).toHaveTextContent(/^The last run didn't finish\.$/);
  const row = await within(detail).findByRole("button", { name: /Couldn't finish this scheduled research/ });
  expect(row).not.toHaveTextContent("briefing");
  await user.click(row);
  const failure = await screen.findByRole("alert");
  expect(within(failure).getByRole("heading", { level: 3 })).toHaveTextContent("Couldn't finish this scheduled research");
  expect(failure.querySelector(":scope > p")).toBeNull();
  expect(within(failure).getByText("Details")).toBeInTheDocument();
});

it("uses scheduled research wording for a legacy briefing failure", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const failed: ScheduledRun = { ...running, kind: "briefing", task_title: "Briefing", status: "failed", finished_at_ms: Date.now(), error: "connect ECONNREFUSED", thread_id: null };
  installTasks(bridge, [{ ...task(failed), kind: "briefing", title: "Briefing" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([failed]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(failed));
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-1" />);

  const failure = await screen.findByRole("alert");
  expect(within(failure).getByRole("heading", { level: 3 })).toHaveTextContent("Couldn't finish this scheduled research");
  expect(within(failure).getByText("Couldn't reach your AI provider. Check your connection and try again.")).toBeVisible();
});

it("marks a check that found nothing to report as quiet, never as waiting to be read", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished = (id: string, at: number, extra: Partial<ScheduledRun>): ScheduledRun =>
    ({ ...running, id: `row-${id}`, run_id: id, status: "succeeded", started_at_ms: at, finished_at_ms: at + 1_000, ...extra });
  const quiet = finished("quiet-run", Date.now() - 86_400_000, { quiet: true, summary: "Neither crossed its line." });
  const reported = finished("reported-run", Date.now(), { summary: "SK hynix crossed its 52-week low." });
  installTasks(bridge, [task(reported)]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([reported, quiet]);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);

  await user.click(await screen.findByRole("button", { name: /Chip news/ }));
  const history = await screen.findByRole("list", { name: "Runs of Chip news" });
  const [reportedRow, quietRow] = within(history).getAllByRole("button");
  expect(reportedRow).toHaveAttribute("data-unread", "true");
  expect(within(reportedRow!).queryByText("Nothing to report")).toBeNull();
  expect(quietRow).toHaveAttribute("data-unread", "false");
  expect(quietRow).toHaveAttribute("data-quiet", "true");
  expect(within(quietRow!).getByText("Nothing to report")).toBeVisible();
  expect(within(quietRow!).getByText("Neither crossed its line.")).toBeVisible();
  expect(within(quietRow!).queryByText("Unread")).toBeNull();
});

it("says a run's session was removed when Continue in Chat finds it gone with its run", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, status: "succeeded", finished_at_ms: Date.now(), summary: "Chip demand held up." };
  installTasks(bridge, [task(finished)]);
  const runs = vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([finished]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(finished));
  const onOpenChat = vi.fn(async () => false);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={onOpenChat} initialRunId="run-1" />);

  const resume = await screen.findByRole("button", { name: "Continue in Chat →" });
  await vi.waitFor(() => expect(runs).toHaveBeenCalled());
  const reads = runs.mock.calls.length;
  await user.click(resume);
  expect(onOpenChat).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1", threadId: "chat-run" }));
  expect(await screen.findByText("This run's session was removed.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Continue in Chat →" })).toBeNull();
  // The history is read again, so a run that left it leaves the list too.
  await vi.waitFor(() => expect(runs.mock.calls.length).toBeGreaterThan(reads));
});

describe("Schedule's login hint", () => {
  beforeEach(() => { vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel"); });
  afterEach(() => { vi.restoreAllMocks(); });
  const visit = (bridge: MockLoupistBridge) => render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
  const hint = "Keep scheduled work running.";
  it("leaves launch at login controls out of Windows schedules", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    bridge.resident = { ...bridge.resident, keepRunning: false, loginItem: "off" };
    installTasks(bridge, [task(running)]);
    const readResident = vi.spyOn(bridge, "briefingResidentSettingsGet");
    visit(bridge);
    expect(await screen.findByRole("button", { name: /Chip news/ })).toBeVisible();
    expect(readResident).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Open at login" })).toBeNull();
  });
  it.each(["dismiss", "enable"])("remembers %s across visits and only confirms for the enabling visit", async action => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    bridge.resident = { ...bridge.resident, keepRunning: false, loginItem: "off" };
    installTasks(bridge, [task(running)]);
    const view = visit(bridge);
    expect(await screen.findByText(hint)).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: action === "enable" ? "Open at login" : "Dismiss" }));
    expect(screen.queryByText(hint)).toBeNull();
    if (action === "enable") {
      expect(screen.getByText("Loupist will open at login")).toBeVisible();
      expect(bridge.resident.keepRunning).toBe(true);
      await bridge.loginItemSet({ enabled: false });
    } else expect(bridge.resident.keepRunning).toBe(false);
    view.unmount();
    visit(bridge);
    await screen.findByRole("heading", { name: "Scheduled work" });
    await act(async () => {});
    expect(screen.queryByText(hint)).toBeNull();
    expect(screen.queryByText("Loupist will open at login")).toBeNull();
  });

  it.each([["paused", "off"], ["active", "on"], ["active", "unavailable"], ["active", "requiresApproval"], ["active", "error"]] as const)(
    "has no hint with task %s and registration %s", async (status, loginItem) => {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      bridge.resident.loginItem = loginItem;
      installTasks(bridge, [{ ...task(running), status }]);
      visit(bridge);
      await screen.findByRole("heading", { name: "Scheduled work" });
      await act(async () => {});
      expect(screen.queryByText(hint)).toBeNull();
    });
});

it("keeps checks and scheduled research in that order", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, status: "succeeded", finished_at_ms: Date.now() };
  const research = task(finished);
  const check = {
    ...task(finished), id: "check-1", title: "Price check", prompt: "Explain the move in full.",
    trigger: { fire_once: false, script: { name: "price-band", version: 1, sha256: "ab" }, state: "on", summary: "Price band", tools: [], args: {}, reads_per_check: 0, approved_versions: [], when_met_summary: "Tell me the move." },
  } as unknown as ScheduledTaskListItem;
  installTasks(bridge, [research, check]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([]);
  vi.spyOn(bridge, "scheduledTriggerEvaluations").mockResolvedValue([]);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);

  const headings = (await screen.findAllByRole("heading", { level: 3 })).filter(heading => heading.querySelector(".schedule-section-name"));
  expect(headings.map(heading => heading.querySelector(".schedule-section-name")?.textContent)).toEqual(["Checks", "Scheduled research"]);
  expect(headings.map(heading => heading.querySelector(".schedule-section-count")?.textContent)).toEqual(["1", "1"]);
  const list = document.querySelector(".schedule-tasks")!;
  const at = (text: string) => list.textContent?.indexOf(text) ?? -1;
  expect(at("Checks")).toBeLessThan(at("Price check"));
  expect(at("Price check")).toBeLessThan(at("Scheduled research"));
  expect(at("Scheduled research")).toBeLessThan(at("Chip news"));
  await user.click(screen.getByRole("button", { name: /Price check/ }));
  const detail = await screen.findByRole("article", { name: "Price check" });
  expect(detail).toHaveTextContent("· Check");
  expect(within(detail).getByText("When it is met")).toBeVisible();
  expect(within(detail).queryByText("Tells you")).toBeNull();
  expect(within(detail).getAllByText("Checks")).toHaveLength(1);
  expect(within(detail).getByText("Tell me the move.")).toBeVisible();
  expect(within(detail).queryByRole("heading", { name: "Prompt" })).toBeNull();
  expect(within(detail).queryByText("Explain the move in full.")).toBeNull();
  await user.click(within(detail).getByRole("button", { name: "Show instructions" }));
  expect(within(detail).getByText("Explain the move in full.")).toBeVisible();
});

it("groups watches in Schedule and changes their notification policy without a run", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  bridge.installScheduledTask({ ...task({ ...running, status: "succeeded" }), report: "when_met",
    delivery: { to: "bot", notify: "now" }, terms: "New filings that bear on your reasons" });
  const change = vi.spyOn(bridge, "scheduledTaskSetDelivery");
  const runNow = vi.spyOn(bridge, "scheduledTaskRunNow");
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
  expect(await screen.findByRole("heading", { name: "Scheduled research" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Watches" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Checks" })).toBeNull();
  await user.click(screen.getByRole("button", { name: /Chip news/ }));
  expect(screen.getByText("New filings that bear on your reasons")).toBeVisible();
  const notifies = screen.getByRole("combobox", { name: "Notifies" });
  expect(notifies).toHaveTextContent(/^Notify right away$/);
  await user.click(notifies);
  const menu = await screen.findByRole("listbox");
  expect(within(menu).queryByRole("option", { name: "Use notification default" })).toBeNull();
  expect(within(menu).getAllByRole("option")).toHaveLength(3);
  await user.click(within(menu).getByRole("option", { name: "Bundle with next alert" }));
  await vi.waitFor(() => expect(notifies).toHaveTextContent(/^Bundle with next alert$/));
  expect(change).toHaveBeenCalledWith({ loupistId: loupist.id, taskId: "task-1", expectedRevision: 1, notify: "digest" });
  await chooseSelectOption(user, screen.getByRole("combobox", { name: "Posts to" }), "Schedule only");
  await vi.waitFor(() => expect(screen.getByRole("combobox", { name: "Notifies" })).toBeDisabled());
  expect(change).toHaveBeenLastCalledWith({ loupistId: loupist.id, taskId: "task-1", expectedRevision: 2, to: "none" });
  expect(runNow).not.toHaveBeenCalled();
});

it("lists a learning program after scheduled research and reads its run", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const brief = ["Follow the filing trail.", "Keep the thesis current.", "Note disagreements.", "Save the source.", "Update the read.", "Stop at the budget.", "One more line for the rest."].join("\n");
  const finished: ScheduledRun = {
    ...running, kind: "learning", task_id: "learn-1", task_title: "Harbor each weekday", status: "interrupted",
    summary: "Partial", finished_at_ms: Date.now(), message_id: "learned-1",
    usage: { requests: 12, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, durationMs: 10 },
    budget: { requests: 12, soft: 8, hard: 11, left_at_start: 40, outcome: "cancelled" },
  };
  const older: ScheduledRun = { ...finished, id: "older", run_id: "older", started_at_ms: finished.started_at_ms - 86_400_000, summary: "Earlier" };
  const program = {
    ...task(finished), id: "learn-1", kind: "learning", title: "Harbor each weekday", prompt: brief,
    schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], hour: 6, minute: 30, timezone: "UTC" },
    program: { depth: "standard", scope: { connections: "all_enabled", web: false }, keeps: { sources: true, lens: true, asset_reads: false } },
    budget: { soft: 8, hard: 12 }, report: "when_new", delivery: { to: "briefing" },
    subjects: [{ asset: "asset-1" }, { asset: "asset-2" }, { name: "A theme" }, { world: "world-1" }],
    hold: { reason: "allowance", local_day: "2026-11-25", provider: null },
  } as unknown as ScheduledTaskListItem;
  const heldCheck = {
    ...task({ ...running, status: "succeeded", run_id: "check-run" }), id: "held-check", title: "Price check",
    hold: { reason: "plan_limit", local_day: "2026-11-25", provider: "openai" },
    trigger: { fire_once: false, script: { name: "price", version: 1, sha256: "ab" }, state: "on", summary: "Price", tools: [], args: {}, reads_per_check: 0, approved_versions: [] },
  } as unknown as ScheduledTaskListItem;
  installTasks(bridge, [program, heldCheck]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([older, finished]);
  vi.spyOn(bridge, "assetsList").mockResolvedValue([{ assetId: "asset-1", name: "Northwind", reference: null, followedAtMs: 1, createdAtMs: 0 }, { assetId: "asset-2", name: "Harbor", reference: null, followedAtMs: 1, createdAtMs: 0 }] as never);
  vi.spyOn(bridge, "usageSummary").mockResolvedValue({ allowance: { background: { limit: 2_000, used: 2_000, reserved: 0, state: "reached" }, worldChat: { limit: 2_000, used: 0, reserved: 0, state: "ok" }, worldShare: { used: 0, limit: 1_000 }, providerHolds: {} } } as never);
  vi.spyOn(bridge, "memoryLearned").mockResolvedValue([{ messageId: "learned-1", pages: [{ recordId: "page-1", title: "Harbor supply", kind: "subject", created: false, outcomes: [{ opId: "op-1", outcome: "added" }, { opId: "op-2", outcome: "section_key" }] }] }]);
  const open = vi.fn(async () => undefined);
  render(<OpenProvider open={open}><ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} onAskHome={vi.fn()} /></OpenProvider>);

  const waiting = await screen.findAllByText("Waiting for tomorrow's allowance");
  const allowance = waiting.map(node => node.closest(".schedule-allowance")).find(Boolean);
  expect(allowance).toBeTruthy();
  expect(allowance).not.toHaveAttribute("data-tone", "warning");
  const names = (await screen.findAllByRole("heading", { level: 3 })).flatMap(heading => heading.querySelector(".schedule-section-name")?.textContent ?? []);
  expect(names).toEqual(["Checks", "Learning"]);
  const list = document.querySelector(".schedule-tasks")!;
  expect(list.textContent?.indexOf("Checks")).toBeLessThan(list.textContent?.indexOf("Learning") ?? -1);
  expect(screen.queryByRole("heading", { name: "Scheduled research" })).toBeNull();
  const row = screen.getByRole("button", { name: /Harbor each weekday/ }).closest("li")!;
  expect(row).toHaveTextContent("Waiting for tomorrow's allowance");
  expect(within(row).getByRole("button", { name: "Northwind" })).toBeVisible();
  expect(within(row).getByText("+1")).toBeVisible();
  expect(row).not.toHaveTextContent("world-1");
  await user.click(within(row).getByRole("button", { name: "Northwind" }));
  expect(open).toHaveBeenCalledWith({ kind: "asset", target: { loupistId: loupist.id, assetId: "asset-1", name: "Northwind" } });
  expect(screen.getByRole("button", { name: /Price check/ }).closest("li")).toHaveTextContent("Your AI plan's limit was reached. Runs resume tomorrow.");

  await user.click(screen.getByRole("button", { name: /Harbor each weekday/ }));
  const detail = await screen.findByRole("article", { name: "Harbor each weekday" });
  expect(within(detail).getByRole("heading", { name: "What to learn" })).toBeVisible();
  expect(within(detail).getByText(/Follow the filing trail/)).toBeVisible();
  await user.click(within(detail).getByRole("button", { name: "Show all" }));
  expect(within(detail).getByText(/One more line for the rest/)).toBeVisible();
  expect(within(detail).getByText("Standard")).toBeVisible();
  expect(within(detail).getByText("Every connection turned on for this Loupist · Web research off")).toBeVisible();
  expect(within(detail).getByText("Sources, Lens")).toBeVisible();
  expect(within(detail).getByText("When there is something new")).toBeVisible();
  expect(within(detail).getByText("Bot")).toBeVisible();
  expect(within(detail).getByText("Up to 12 requests a run, wrapping up near 8.")).toBeVisible();
  expect(within(detail).getByRole("button", { name: "Ask Bot to change" })).toBeVisible();
  expect(within(detail).queryByRole("combobox", { name: "Posts to" })).toBeNull();
  const history = within(detail).getByRole("list", { name: "Runs of Harbor each weekday" });
  expect(within(history).getAllByRole("button")[0]).toHaveTextContent("Stopped at its request limit.");

  await user.click(within(history).getAllByRole("button")[0]!);
  expect(await screen.findByText("12 requests · stopped at its request limit")).toBeVisible();
  expect(await screen.findByText("Learned 2 things")).toBeVisible();
  expect(screen.getByText("Harbor supply")).toBeVisible();
  expect(screen.getByText(/Added/)).toBeVisible();
  expect(screen.queryByText("section_key")).toBeNull();
  expect(screen.queryByText("page-1")).toBeNull();
  const learned = screen.getByText("Harbor supply").closest("ul")!;
  expect(learned).toHaveClass("schedule-learned");
  expect(getComputedStyle(learned).display).toBe("flex");
  expect(getComputedStyle(learned).flexWrap).toBe("wrap");
  expect(learned.querySelector("svg")).toBeNull();
  const bar = screen.getByText("12 requests · stopped at its request limit").closest(".schedule-run-bar");
  expect(screen.getByRole("button", { name: "Undo this run" }).closest(".schedule-run-bar")).toBe(bar);
  expect(screen.queryByText(/Memory ·/)).toBeNull();
  expect(screen.queryByText("AI can be wrong. Not a licensed financial adviser.")).toBeNull();
});

it("undoes a learning run and keeps the stored count when that run is loaded again", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, kind: "learning", message_id: "learned-undo", status: "succeeded", finished_at_ms: Date.now(), summary: "Learned it." };
  installTasks(bridge, [{ ...task(finished), kind: "learning" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "memoryLearned").mockResolvedValue([]);
  const undo = vi.spyOn(bridge, "memoryMessageUndo").mockResolvedValue({ undone: 2, kept: 1 });
  const first = render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRun={finished} initialRunId={finished.run_id} />);
  await user.click(await screen.findByRole("button", { name: "Undo this run" }));
  expect(undo).toHaveBeenCalledWith({ loupistId: loupist.id, messageId: "learned-undo" });
  expect(await screen.findByText("Undid this run. 1 sections changed since and were kept.")).toBeVisible();
  first.unmount();
  const reloaded: ScheduledRun = { ...finished, undo: { undone: 2, kept: 1 } };
  installTasks(bridge, [{ ...task(reloaded), kind: "learning" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([reloaded]);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRun={reloaded} initialRunId={reloaded.run_id} />);
  expect(await screen.findByText("Undid this run. 1 sections changed since and were kept.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Undo this run" })).toBeNull();
  expect(undo).toHaveBeenCalledOnce();
});

it("shows the kept count from a loaded run without asking to undo again", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, kind: "learning", message_id: "learned-undo", status: "succeeded", finished_at_ms: Date.now(), summary: "Learned it.", undo: { undone: 2, kept: 4 } };
  installTasks(bridge, [{ ...task(finished), kind: "learning" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "memoryLearned").mockResolvedValue([]);
  const undo = vi.spyOn(bridge, "memoryMessageUndo");
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRun={finished} initialRunId={finished.run_id} />);
  expect(await screen.findByText("Undid this run. 4 sections changed since and were kept.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Undo this run" })).toBeNull();
  expect(undo).not.toHaveBeenCalled();
});

it("says a learning program is waiting when the app-wide learning slot is taken", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, kind: "learning", status: "succeeded", finished_at_ms: Date.now(), summary: "Chip demand held up." };
  installTasks(bridge, [{ ...task(finished), id: "learn-1", kind: "learning", title: "Harbor each weekday" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "usageSummary").mockResolvedValue({ allowance: { learningRunning: true, background: { limit: 2_000, used: 0, reserved: 0, state: "ok" }, worldChat: { limit: 2_000, used: 0, reserved: 0, state: "ok" }, worldShare: { used: 0, limit: 1_000 }, providerHolds: {} } } as never);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
  const row = (await screen.findByRole("button", { name: /Harbor each weekday/ })).closest("li")!;
  await waitFor(() => expect(row).toHaveTextContent("Waiting for another learning run"));
  expect(row).not.toHaveTextContent("Chip demand held up.");
});

it("renders the loading state inside the padded schedule column", () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "attentionList").mockReturnValue(new Promise(() => {}));
  const { container } = render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
  const status = screen.getByRole("status");
  expect(status).toHaveClass("schedule-loading");
  expect(status.closest(".briefings-layout .schedule-list")).toBe(container.querySelector(".briefings-layout .schedule-list"));
});

it("confirms awaiting proposals inline in one click and routes untested checks to Review", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const dry = {
    replay_mode: "replayed" as const, today_met: false, today_reading: "Northwind −1.2%", today_outcome: "not_met" as const,
    fired_on: [], replayed: 10, unreplayed: 0, days: [], reads: 2,
    scores: { previous_met: 0, next_met: 0, compared: 0, days: [] },
  };
  const proposal = {
    ...task(running), id: "proposal-1", title: "Weekly summary", status: "paused", awaiting_confirmation: true,
    revision: 2, schedule: { kind: "daily", hour: 8, minute: 0, timezone: "UTC" }, latest_run: null, terms: "New filings",
  } as unknown as ScheduledTaskListItem;
  const updateProposal = {
    ...proposal, id: "proposal-update", title: "Evening check", replaces: { id: "live-1", revision: 1 },
  } as unknown as ScheduledTaskListItem;
  const testedCheck = {
    ...proposal, id: "check-tested", title: "Tested check", revision: 4,
    trigger: { fire_once: false, script: { name: "price-band", version: 2, sha256: "aa" }, state: "proposed", summary: "5% band", tools: [], args: {}, reads_per_check: 1, approved_versions: [], proposal_test: dry },
  } as unknown as ScheduledTaskListItem;
  const untestedCheck = {
    ...proposal, id: "check-untested", title: "Untested check", revision: 5,
    trigger: { fire_once: false, script: { name: "fact-changes", version: 1, sha256: "bb" }, state: "proposed", summary: "Fact changes", tools: [], args: {}, reads_per_check: 0, approved_versions: [] },
  } as unknown as ScheduledTaskListItem;
  installTasks(bridge, [proposal, updateProposal, testedCheck, untestedCheck]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([]);
  vi.spyOn(bridge, "scheduledTriggerEvaluations").mockResolvedValue([]);
  const confirm = vi.spyOn(bridge, "scheduledTaskConfirm").mockResolvedValue(proposal as never);
  const approve = vi.spyOn(bridge, "scheduledTriggerApprove").mockResolvedValue(testedCheck as never);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} onAskHome={vi.fn()} />);

  const updateRow = (await screen.findByRole("button", { name: /Evening check/ })).closest("li")!;
  expect(updateRow).toHaveTextContent("Proposed update");

  const proposalRow = screen.getByRole("button", { name: /Weekly summary/ }).closest("li")!;
  await user.click(within(proposalRow).getByRole("button", { name: "Turn on" }));
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loupist_id: loupist.id, task_id: "proposal-1", expected_revision: 2, snapshot_epoch: expect.any(String), snapshot_revision: expect.any(Number) }));

  const testedRow = screen.getByRole("button", { name: /Tested check/ }).closest("li")!;
  await user.click(within(testedRow).getByRole("button", { name: "Turn on" }));
  expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loupist_id: loupist.id, task_id: "check-tested", expected_revision: 4, version: 2, sha256: "aa", snapshot_epoch: expect.any(String), snapshot_revision: expect.any(Number) }));

  const untestedRow = screen.getByRole("button", { name: /Untested check/ }).closest("li")!;
  await user.click(within(untestedRow).getByRole("button", { name: "Review" }));
  const detail = await screen.findByRole("article", { name: "Untested check" });
  expect(within(detail).getByText("Run Test now first to check recent data, then turn it on.")).toBeVisible();
  expect(within(detail).getAllByRole("button", { name: /Change/ })).toHaveLength(1);
});

it("shows row outcomes and subject chips on checks and scheduled research", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const quietRun: ScheduledRun = { ...running, status: "succeeded", quiet: true, summary: "No news.", finished_at_ms: Date.now() };
  const reportedRun: ScheduledRun = { ...running, run_id: "run-2", status: "succeeded", quiet: false, summary: "Margin widened 200 bps.", finished_at_ms: Date.now() };
  const check = {
    ...task(quietRun), id: "check-row", title: "Band watch", latest_run: null,
    subjects: [{ asset: "asset-1" }],
    trigger: {
      fire_once: false, script: { name: "price-band", version: 1, sha256: "aa" }, state: "on", summary: "Band", tools: [], args: {}, reads_per_check: 1, approved_versions: [],
      last: { at_ms: Date.now(), scheduled_for_ms: Date.now(), outcome: "not_met", reading: "No asset beyond the band", evidence: {}, version: 1, sha256: "aa", reads: 1, coalesced: false, ledger: [] },
    },
  } as unknown as ScheduledTaskListItem;
  const quietResearch = { ...task(quietRun), id: "quiet-row", title: "Quiet watch", subjects: [{ asset: "asset-1" }] } as unknown as ScheduledTaskListItem;
  const reportedResearch = { ...task(reportedRun), id: "reported-row", title: "Margin watch" } as unknown as ScheduledTaskListItem;
  installTasks(bridge, [check, quietResearch, reportedResearch]);
  vi.spyOn(bridge, "assetsList").mockResolvedValue([{ assetId: "asset-1", name: "Northwind", reference: null, followedAtMs: 1, createdAtMs: 0 }] as never);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);

  const checkRow = (await screen.findByRole("button", { name: /Band watch/ })).closest("li")!;
  expect(checkRow).toHaveTextContent("Not met · No asset beyond the band");
  expect(await within(checkRow).findByText("Northwind")).toBeVisible();

  const quietEl = screen.getByRole("button", { name: /Quiet watch/ }).closest("li")!;
  expect(quietEl).toHaveTextContent("Nothing to report");
  expect(within(quietEl).getByText("Northwind")).toBeVisible();

  const reportedEl = screen.getByRole("button", { name: /Margin watch/ }).closest("li")!;
  expect(reportedEl).toHaveTextContent("Margin widened 200 bps.");
});

it("localizes check outcome readings in Korean without exposing raw English templates", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const evaluation = {
    at_ms: Date.parse("2026-12-01T08:00:00Z"),
    outcome: "not_met",
    reading: "No asset beyond the band",
  } as TriggerEvaluation;
  const check = {
    ...task(running),
    id: "check-ko",
    title: "삼성전자 변동 알림",
    latest_run: null,
    subjects: [{ asset: "kr-005930" }],
    trigger: {
      fire_once: false, script: { name: "price-band", version: 1, sha256: "aa" },
      state: "on",
      summary: "변동폭 확인",
      tools: [],
      args: {},
      reads_per_check: 1,
      approved_versions: [],
      last: evaluation,
      evaluations: [],
    },
  } as unknown as ScheduledTaskListItem;
  installTasks(bridge, [check]);
  vi.spyOn(bridge, "scheduledTriggerEvaluations").mockResolvedValue([evaluation]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([]);
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
    const rowEl = (await screen.findByRole("button", { name: /삼성전자 변동 알림/ })).closest("li")!;
    expect(rowEl).toHaveTextContent("미충족 · 변동 기준을 넘은 자산 없음");
    expect(rowEl).not.toHaveTextContent("No asset beyond the band");
    await userEvent.setup().click(within(rowEl).getByRole("button", { name: /삼성전자 변동 알림/ }));
    const history = await screen.findByRole("list", { name: "점검 기록" });
    expect(within(history).getByText("변동 기준을 넘은 자산 없음")).toBeVisible();
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

function learningProgram(patch: Record<string, unknown> = {}) {
  return {
    id: "learn-nordic", loupist_id: loupist.id, kind: "learning", title: "Nordic hydropower reservoirs",
    prompt: "Weekly reservoir levels and their effect on power prices.",
    schedule: { kind: "weekly", days: [1, 4], hour: 7, minute: 0, timezone: "Europe/Oslo" },
    target: { kind: "dedicated_chat" }, model_profile_id: "", thinking_level: "", run_options: {},
    use_memory: true, update_memory: true, status: "active", revision: 3,
    next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
    session_thread_id: null, awaiting_confirmation: false,
    program: { depth: "standard", scope: { connections: "all_enabled", web: true }, keeps: { sources: true, lens: true, asset_reads: false } },
    subjects: [{ name: "Nord Pool" }], report: "when_new", delivery: { to: "bot" },
    ...patch,
  } as ScheduledTask;
}

it("keeps an unsaved learning-program draft when a refresh advances the revision", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const program = learningProgram();
  bridge.installScheduledTask(program);
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialTaskId="learn-nordic" />);
  const detail = await screen.findByRole("article", { name: "Nordic hydropower reservoirs" });
  await user.click(within(detail).getByRole("button", { name: "Edit" }));
  const editor = await screen.findByRole("dialog", { name: "Edit learning program" });
  const title = within(editor).getByRole("textbox", { name: "Title" });
  await user.type(title, " draft");
  expect(title).toHaveValue("Nordic hydropower reservoirs draft");

  bridge.installScheduledTask(learningProgram({
    revision: 4,
    program: { depth: "deep", scope: { connections: "all_enabled", web: true }, keeps: { sources: true, lens: true, asset_reads: false } },
  }));
  await waitFor(() => expect(within(detail).getByText("Deep")).toBeVisible());
  expect(screen.getByRole("dialog", { name: "Edit learning program" })).toBeVisible();
  expect(within(editor).getByRole("textbox", { name: "Title" })).toHaveValue("Nordic hydropower reservoirs draft");
  expect(within(editor).getByRole("radio", { name: "Standard" })).toBeChecked();
});

it("offers followed assets when editing a learning program that has no subjects", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  bridge.assets.installAsset({ name: "Harborline Logistics", assetId: "ast_0123456789abcdef", followedBy: [loupist.id] });
  bridge.installScheduledTask(learningProgram({ subjects: [] }));
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialTaskId="learn-nordic" />);
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  const editor = await screen.findByRole("dialog", { name: "Edit learning program" });
  await user.click(await within(editor).findByRole("combobox", { name: "Add a followed asset" }));
  expect(await screen.findByRole("option", { name: "Harborline Logistics" })).toBeVisible();
});

it("resolves a briefing reader's next-run line by the selected run's exact taskId, even when another edition was updated last (P2-04)", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const morningRun: ScheduledRun = {
    ...running, run_id: "run-morning", task_id: "briefing-morning", kind: "briefing", task_title: "Briefings",
    status: "succeeded", finished_at_ms: Date.now(), thread_id: null, summary: "Morning notes.",
    briefing_context: { symbols: [], principlesChecked: 0, newFacts: 0, disputedEntityIds: [], changed: { names: 0, relations: 0, conflicts: 0, rows: [] }, ahead: [] },
  };
  const eveningRun: ScheduledRun = {
    ...morningRun, run_id: "run-evening", task_id: "briefing-evening", task_title: "Evening briefing", summary: "Evening notes.",
  };
  const morningNext = Date.UTC(2030, 5, 10, 8, 0);
  const eveningNext = Date.UTC(2030, 5, 10, 18, 30);
  const morningTask = {
    ...task(morningRun), id: "briefing-morning", kind: "briefing", edition: "morning", title: "Briefings",
    status: "active", next_run_at_ms: morningNext, schedule: { kind: "daily", hour: 8, minute: 0, timezone: "UTC" },
  } as ScheduledTaskListItem;
  const eveningPaused = {
    ...task(eveningRun), id: "briefing-evening", kind: "briefing", edition: "evening", title: "Evening briefing",
    status: "paused", next_run_at_ms: eveningNext, schedule: { kind: "daily", hour: 18, minute: 30, timezone: "UTC" },
  } as ScheduledTaskListItem;
  // Morning appears first in task list; evening is paused so its reader must NOT show morning's next run.
  installTasks(bridge, [morningTask, eveningPaused]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(eveningRun));
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-evening" />);
  const reader = await screen.findByRole("article");
  expect(await within(reader).findByText("Evening notes.")).toBeVisible();
  expect(within(reader).queryByText(/Next:/i)).toBeNull();
});

it("opens a retained notification run via O(1) inboxRunGet without scanning inboxList pages (P2-06)", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const deepRun: ScheduledRun = { ...running, run_id: "run-1001", task_id: "task-21", status: "succeeded", finished_at_ms: Date.now(), thread_id: null, summary: "Run #1,001 retained." };
  installTasks(bridge, [{ ...task(deepRun), id: "task-21", title: "Task 21" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([deepRun]);
  const listSpy = vi.spyOn(bridge, "inboxList");
  const getSpy = vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(deepRun));
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-1001" />);
  const reader = await screen.findByRole("article");
  expect(await within(reader).findByText("Run #1,001 retained.")).toBeVisible();
  expect(getSpy).toHaveBeenCalledExactlyOnceWith({ loupistId: loupist.id, runId: "run-1001" });
  expect(listSpy).not.toHaveBeenCalled();
});

it("keeps a late Run now reply from displacing a newly selected task or polluting another failed run (P2-07)", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const failedA: ScheduledRun = { ...running, run_id: "run-a", task_id: "task-a", task_title: "Task A", status: "failed", finished_at_ms: Date.now(), error: "boom A", thread_id: null };
  const failedB: ScheduledRun = { ...running, run_id: "run-b", task_id: "task-b", task_title: "Task B", status: "failed", finished_at_ms: Date.now(), error: "boom B", thread_id: null };
  installTasks(bridge, [
    { ...task(failedA), id: "task-a", title: "Task A" } as ScheduledTaskListItem,
    { ...task(failedB), id: "task-b", title: "Task B" } as ScheduledTaskListItem,
  ]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockImplementation(async ({ task_id }) => task_id === "task-a" ? [failedA] : [failedB]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(failedA));
  let resolveRunNow: (() => void) | undefined;
  vi.spyOn(bridge, "scheduledTaskRunNow").mockImplementation(() => new Promise((resolve) => { resolveRunNow = () => resolve(undefined as never); }));

  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-a" />);
  const failureA = await screen.findByRole("alert");
  await user.click(within(failureA).getByRole("button", { name: "Run now" }));
  // Navigate away from run A -> Task A -> Task B while Task A's Run now is still pending.
  await user.click(screen.getByRole("button", { name: "← Task A" }));
  expect(await screen.findByRole("article", { name: "Task A" })).toBeVisible();
  await user.click(await screen.findByRole("button", { name: /^Task B/ }));
  expect(await screen.findByRole("article", { name: "Task B" })).toBeVisible();
  // Now resolve Task A's Run now — Task B must remain selected!
  await act(async () => { resolveRunNow?.(); });
  expect(screen.getByRole("article", { name: "Task B" })).toBeVisible();
});

it("arms the unread dwell timer only after the selected run report finishes loading, never on a spinner or load error (P2-15)", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const answer: ChatMessage = { id: "ans-1", role: "assistant", status: "complete", content: "Loaded report body.", created_at: new Date().toISOString() };
  const finished: ScheduledRun = { ...running, run_id: "run-read", status: "succeeded", finished_at_ms: Date.now(), message_id: answer.id, read_at_ms: null, summary: "" };
  installTasks(bridge, [task(finished)]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([finished]);
  vi.spyOn(bridge, "inboxRunGet").mockResolvedValue(inboxItemOf(finished));
  const markRead = vi.spyOn(bridge, "inboxMarkRead").mockResolvedValue(undefined);
  const workspace = await bridge.loupistSelect(loupist.id);
  let selectCall = 0;
  vi.spyOn(bridge, "loupistSelect").mockImplementation(async () => {
    selectCall += 1;
    if (selectCall === 1) throw new Error("temporary read failure");
    return { ...workspace, threads: [{ ...workspace.threads[0]!, id: "chat-run", home: false, messages: [answer] }] } as LoupistWorkspace;
  });

  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-read" />);
  expect(await screen.findByRole("alert")).toBeVisible();
  // Wait > 1.1s while errored — must NEVER mark read on an error state!
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1150)); });
  expect(markRead).not.toHaveBeenCalled();

  // Retry succeeds and presents the report — now dwell marks read after 1s.
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Loaded report body.")).toBeVisible();
  await vi.waitFor(() => expect(markRead).toHaveBeenCalledExactlyOnceWith({ loupistId: loupist.id, runIds: ["run-read"] }), { timeout: 2_000 });
});

it("does not mark unread runs read while covered or for an empty successful run, and requires a fresh full dwell after returning (Finding 4)", async () => {
  vi.useFakeTimers();
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const answer: ChatMessage = { id: "ans-cov", role: "assistant", status: "complete", content: "Covered report body.", created_at: new Date().toISOString() };
    const unreadRun: ScheduledRun = { ...running, run_id: "run-cov", status: "succeeded", finished_at_ms: Date.now(), message_id: answer.id, read_at_ms: null, summary: "Summary text" };
    const emptyRun: ScheduledRun = { ...running, run_id: "run-empty", status: "succeeded", finished_at_ms: Date.now(), message_id: null, read_at_ms: null, summary: "" };
    installTasks(bridge, [task(unreadRun)]);
    vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([unreadRun]);
    vi.spyOn(bridge, "inboxRunGet").mockImplementation(async ({ runId }) => inboxItemOf(runId === "run-empty" ? emptyRun : unreadRun));
    const markRead = vi.spyOn(bridge, "inboxMarkRead").mockResolvedValue(undefined);
    const workspace = await bridge.loupistSelect(loupist.id);
    vi.spyOn(bridge, "loupistSelect").mockResolvedValue({ ...workspace, threads: [{ ...workspace.threads[0]!, id: "chat-run", home: false, messages: [answer] }] } as LoupistWorkspace);

    // 1) Mounted inside an inert, aria-hidden stage (covered BEFORE dwell): must never mark read.
    const view = render(
      <div inert aria-hidden="true">
        <ScheduleView covered bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-cov" />
      </div>,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await vi.advanceTimersByTimeAsync(1500); });
    expect(markRead).not.toHaveBeenCalled();

    // 2) Uncover, wait 600ms, cover again DURING dwell, wait 1500ms: timer must cancel.
    view.rerender(
      <div>
        <ScheduleView covered={false} bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-cov" />
      </div>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(markRead).not.toHaveBeenCalled();
    view.rerender(
      <div inert aria-hidden="true">
        <ScheduleView covered bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-cov" />
      </div>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(markRead).not.toHaveBeenCalled();

    // 3) Return: requires a FRESH full 1000ms dwell (not 400ms remaining!).
    view.rerender(
      <div>
        <ScheduleView covered={false} bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-cov" />
      </div>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(markRead).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(markRead).toHaveBeenCalledExactlyOnceWith({ loupistId: loupist.id, runIds: ["run-cov"] });
    view.unmount();

    // 4) Empty successful run (no message_id, no answer, no summary): must NEVER mark read.
    markRead.mockClear();
    render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} initialRunId="run-empty" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await vi.advanceTimersByTimeAsync(2000); });
    expect(markRead).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("moves focus to the detail heading on entry, supports Escape from the list while deferring to dialogs, and restores focus on close (Finding 9)", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const finished: ScheduledRun = { ...running, run_id: "run-focus", task_id: "task-focus", task_title: "Focus Task", status: "succeeded", finished_at_ms: Date.now(), summary: "Done." };
  installTasks(bridge, [{ ...task(finished), id: "task-focus", title: "Focus Task" } as ScheduledTaskListItem]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([finished]);

  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
  const rowBtn = await screen.findByRole("button", { name: /Focus Task/ });
  await user.click(rowBtn);
  const detail = await screen.findByRole("article", { name: "Focus Task" });
  const detailHeading = within(detail).getByRole("heading", { level: 2, name: "Focus Task" });
  await waitFor(() => expect(detailHeading).toHaveFocus());

  // Escape inside a nested dialog inside ScheduleView must NOT close the task detail.
  const nestedDialog = document.createElement("div");
  nestedDialog.setAttribute("role", "dialog");
  const nestedBtn = document.createElement("button");
  nestedDialog.append(nestedBtn);
  detail.append(nestedDialog);
  fireEvent.keyDown(nestedBtn, { key: "Escape" });
  expect(screen.getByRole("article", { name: "Focus Task" })).toBeVisible();
  nestedDialog.remove();

  // Escape fired even from the list side on a split desktop closes the open task and restores focus to the list row!
  fireEvent.keyDown(rowBtn, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("article", { name: "Focus Task" })).toBeNull());
  await waitFor(() => expect(screen.getByRole("button", { name: /Focus Task/ })).toHaveFocus());
});

it("closes on the first Escape after closing on desktop and reopening at narrow width", async () => {
  let width = 1280;
  let roCallback: ResizeObserverCallback | undefined;
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    width, height: 820, top: 0, left: 0, bottom: 820, right: width, x: 0, y: 0, toJSON: () => ({}),
  }));
  const roSpy = vi.spyOn(globalThis, "ResizeObserver").mockImplementation(function MockRO(cb: ResizeObserverCallback) {
    roCallback = cb;
    return { observe: () => {}, unobserve: () => {}, disconnect: () => {} };
  } as unknown as typeof ResizeObserver);

  try {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const finished: ScheduledRun = { ...running, run_id: "run-w", task_id: "task-w", task_title: "Width Watch", status: "succeeded", finished_at_ms: Date.now(), summary: "Done." };
    installTasks(bridge, [{ ...task(finished), id: "task-w", title: "Width Watch" } as ScheduledTaskListItem]);
    vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([finished]);

    const { container } = render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} />);
    const row = await screen.findByRole("button", { name: /Width Watch/ });
    await user.click(row);
    const desktopDetail = await screen.findByRole("article", { name: "Width Watch" });
    const listPane = container.querySelector<HTMLElement>(".schedule-list")!;
    expect(within(desktopDetail).queryByRole("button", { name: "← Schedule" })).toBeNull();
    expect(listPane).not.toHaveAttribute("inert");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(desktopDetail).not.toBeInTheDocument());
    await waitFor(() => expect(row).toHaveFocus());

    width = 700;
    await act(async () => {
      roCallback?.([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    await user.click(row);
    const narrowDetail = await screen.findByRole("article", { name: "Width Watch" });
    expect(within(narrowDetail).getByRole("button", { name: "← Schedule" })).toBeVisible();
    expect(listPane).toHaveAttribute("inert");
    expect(listPane).toHaveAttribute("aria-hidden", "true");
    await waitFor(() => expect(within(narrowDetail).getByRole("heading", { name: "Width Watch" })).toHaveFocus());

    await user.keyboard("{Escape}");
    await waitFor(() => expect(narrowDetail).not.toBeInTheDocument());
    expect(listPane).not.toHaveAttribute("inert");
    await waitFor(() => expect(row).toHaveFocus());
  } finally {
    rectSpy.mockRestore();
    roSpy.mockRestore();
  }
});

it.each([
  ["active", "Pause", "paused"],
  ["paused", "Resume", "active"],
] as const)("keeps the approved %s check's controls in the overflow during a script update", async (status, label, nextStatus) => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const approved = { version: 1, sha256: "ff", at_ms: 1 };
  const check: ScheduledTaskListItem = {
    ...task(running),
    title: "Fact changes",
    preset: "fact-changes",
    status,
    latest_run: null,
    schedule: { kind: "interval", every_minutes: 60 },
    trigger: {
      fire_once: false, script: { name: "world-change", version: approved.version, sha256: approved.sha256 },
      summary: "Fact changes",
      tools: [],
      args: {},
      state: "update_proposed",
      script_state: {},
      evaluations: [],
      counters: { today: { day: "2026-12-01", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
      approved,
      approved_versions: [approved],
      pending: { version: 2, sha256: "aa" },
      stale_after_days: 5,
      reads_per_check: 0,
    },
  };
  installTasks(bridge, [check]);
  const runNow = vi.spyOn(bridge, "scheduledTaskRunNow").mockResolvedValue(running);
  const setStatus = vi.spyOn(bridge, "scheduledTaskSetStatus");
  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} onAskHome={vi.fn()} />);

  if (status === "paused") await user.click(await screen.findByRole("radio", { name: "All" }));
  await user.click(await screen.findByRole("button", { name: /^Fact changes/ }));
  const detail = await screen.findByRole("article", { name: "Fact changes" });
  const more = within(detail).getByRole("button", { name: "More actions for Fact changes" });
  expect(within(detail).getByRole("button", { name: "Update to v2" })).toBeVisible();
  expect(within(detail).getByRole("button", { name: "Test now" })).toBeVisible();
  expect(within(detail).queryByRole("button", { name: "Run now" })).toBeNull();
  expect(within(detail).queryByRole("button", { name: label })).toBeNull();

  await user.click(more);
  const menu = await screen.findByRole("menu");
  expect(within(menu).getAllByRole("menuitem").map(item => item.textContent))
    .toEqual(["Run now", label, "Edit in Bot", "View code", "Delete…"]);
  await user.click(within(menu).getByRole("menuitem", { name: "Run now" }));
  expect(runNow).toHaveBeenCalledExactlyOnceWith({ loupist_id: loupist.id, task_id: check.id });

  await user.click(more);
  await user.click(await screen.findByRole("menuitem", { name: label }));
  expect(setStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    loupist_id: loupist.id, task_id: check.id, expected_revision: check.revision, status: nextStatus,
  }));
  const saved = await bridge.scheduledTaskGet({ loupist_id: loupist.id, task_id: check.id });
  expect(saved?.trigger).toMatchObject({ approved, pending: check.trigger!.pending });
});

it("renders a single state-aware action bar, omits irrelevant args/Reads: —, and localizes Fact changes check in Korean", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  bridge.assets.installAsset({ name: "Samsung Electronics", ticker: "005930", exchange: "KS" });
  const [samsung] = await bridge.assetsList({ loupistId: loupist.id });
  let finishTest!: () => void;
  const evaluation: TriggerEvaluation = {
    at_ms: Date.parse("2026-12-01T08:00:00Z"),
    scheduled_for_ms: Date.parse("2026-12-01T08:00:00Z"),
    outcome: "not_met",
    reading: "No new fact",
    evidence: {},
    version: 1,
    sha256: "ff",
    reads: 0,
    coalesced: false,
    ledger: [],
  };
  const proposedFact = {
    ...task(running),
    id: "fact-1",
    title: "Fact changes",
    preset: "fact-changes",
    status: "paused",
    awaiting_confirmation: true,
    latest_run: null,
    prompt: "Check facts that ended or restarted.",
    schedule: { kind: "interval", every_minutes: 60 },
    trigger: {
      fire_once: false, script: { name: "world-change", version: 1, sha256: "ff" },
      summary: "Fact changes",
      when_met_summary: "schedule.preset.factChanges.whenMet",
      tools: [],
      args: { asset_ids: [samsung!.assetId], band_percent: 5 },
      state: "proposed",
      script_state: {},
      evaluations: [],
      counters: { today: { day: "2026-12-01", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
      approved_versions: [],
      stale_after_days: 5,
      reads_per_check: 0,
    },
  } as unknown as ScheduledTaskListItem;

  installTasks(bridge, [proposedFact]);
  vi.spyOn(bridge, "scheduledTaskRuns").mockResolvedValue([]);
  vi.spyOn(bridge, "scheduledTriggerEvaluations").mockResolvedValue([]);
  vi.spyOn(bridge, "scheduledTriggerTest").mockImplementation(() => new Promise(resolve => {
    finishTest = () => resolve(evaluation);
  }));

  render(<ScheduleView bridge={bridge} loupist={loupist} theme="light" open={vi.fn()} onOpenChat={vi.fn()} onAskHome={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: /^Fact changes/ }));
  const detail = await screen.findByRole("article", { name: "Fact changes" });
  const actionRow = detail.querySelector<HTMLElement>(".schedule-task-actions")!;
  expect(within(actionRow).getByRole("button", { name: "Turn on" })).toBeDisabled();
  expect(within(actionRow).getByRole("button", { name: "Test now" })).toBeEnabled();
  expect(within(actionRow).queryByRole("button", { name: "Run now" })).toBeNull();
  expect(within(actionRow).getAllByRole("button")).toHaveLength(3);
  await user.click(within(actionRow).getByRole("button", { name: "More actions for Fact changes" }));
  const menu = await screen.findByRole("menu");
  expect(within(menu).getAllByRole("menuitem").map(item => item.textContent))
    .toEqual(["Edit in Bot", "View code", "Delete…"]);
  await user.keyboard("{Escape}");
  expect(within(detail).queryByText("Band percent")).toBeNull();
  expect(within(detail).queryByText("Reads")).toBeNull();
  expect(within(detail).queryByText("—")).toBeNull();
  expect(await within(detail).findByText("Samsung Electronics")).toBeVisible();

  await user.click(within(actionRow).getByRole("button", { name: "Test now" }));
  expect(await within(detail).findByText("Testing on recent data… This can take up to a minute.")).toBeVisible();
  await act(async () => { finishTest(); });
  expect(await within(detail).findByText("No new fact")).toBeVisible();

  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(screen.getByRole("button", { name: "새 예약" })).toBeVisible();
    expect(within(detail).getByRole("heading", { level: 3, name: "요약" })).toBeVisible();
    expect(within(detail).getByRole("heading", { level: 3, name: "전달 및 알림" })).toBeVisible();
    expect(within(detail).getByRole("heading", { level: 3, name: "점검 기록" })).toBeVisible();
    expect(within(detail).queryByText("변동 폭 기준")).toBeNull();
    expect(within(detail).queryByText("읽는 것")).toBeNull();
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});
