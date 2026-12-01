import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLoupistVisit } from "../../app/loupistVisit";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import type { ScheduleReceipt } from "../../types";
import { NeedsAttention } from "../app/NeedsAttention";
import { SidebarProvider } from "../ui/sidebar";
import { BotScheduleTasks, useBotScheduleTasks } from "./BotScheduleTasks";
import { BotNeedsYou } from "./BotNeedsYou";
import { ChatExecutionProvider } from "./ChatExecutionContext";
import { OpenProvider } from "../navigation/Open";
import { MessageSchedules } from "./MessageSchedules";

const loupistId = MOCK_LOUPISTS[0]!.id;
const weekly = { kind: "weekly" as const, days: [1], hour: 8, minute: 0, timezone: "Asia/Seoul" };

async function proposed() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const task = await bridge.proposeScheduledTask({
    loupist_id: loupistId, title: "Compare inventory days", prompt: "Compare inventory days across what I follow.", schedule: weekly,
    target: { kind: "new_chat" }, model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false, status: "active",
  });
  const receipt: ScheduleReceipt = { task_id: task.id, title: task.title, revision: task.revision, action: "created", status: "paused", schedule: weekly,
    target: { kind: "new_chat" }, next_run_at_ms: null, use_memory: true, update_memory: false, awaiting_confirmation: true };
  const view = () => <ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[receipt]} />
  </ChatExecutionProvider>;
  return { bridge, task, receipt, view };
}

it("keeps a routine set up from a sentence paused until the user turns it on", async () => {
  const user = userEvent.setup();
  const { bridge, task, view } = await proposed();
  render(view());
  const card = await screen.findByRole("article", { name: "Scheduled task: Compare inventory days" });
  expect(await within(card).findByText("Waiting for your OK")).toBeVisible();
  expect(within(card).queryByText(/may incur AI charges/)).toBeNull();
  await expect(bridge.scheduledTaskRunNow({ loupist_id: loupistId, task_id: task.id })).rejects.toThrow("waiting for approval");
  await user.click(within(card).getByRole("button", { name: "Turn on" }));
  expect(await within(card).findByText("Active")).toBeVisible();
  expect(within(card).getByText(/^Next run /)).toBeVisible();
  expect(within(card).queryByRole("button", { name: "Turn on" })).not.toBeInTheDocument();
  expect(await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id })).toMatchObject({ status: "active", awaiting_confirmation: false });
});

it("sends the displayed revision and leaves a changed proposal paused", async () => {
  const user = userEvent.setup();
  const { bridge, task, view } = await proposed();
  const confirm = vi.spyOn(bridge, "scheduledTaskConfirm");
  render(view());
  const button = await screen.findByRole("button", { name: "Turn on" });
  bridge.installScheduledTask({ ...task, revision: task.revision + 1, prompt: "A different check" });
  await user.click(button);
  expect(confirm).toHaveBeenCalledExactlyOnceWith({
    loupist_id: loupistId, task_id: task.id, expected_revision: task.revision,
  });
  expect((await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id }))?.status).toBe("paused");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Turn on" })).not.toBeInTheDocument());
});

it("shows and confirms the same proposal revision in Needs you", async () => {
  const user = userEvent.setup();
  const { bridge, task } = await proposed();
  const next = { ...task, title: "Review cash flow", revision: task.revision + 1,
    schedule: { kind: "interval" as const, every_minutes: 45 } };
  bridge.installScheduledTask(next);
  const confirm = vi.spyOn(bridge, "scheduledTaskConfirm");
  render(<BotNeedsYou items={[{
    kind: "proposal", recordId: task.id, loupistId, loupistName: "Research", title: task.title, atMs: 0,
  }]} bridge={bridge} loupistId={loupistId} onOpen={vi.fn()} onAsk={vi.fn()} />);
  expect(await screen.findByText(/Review cash flow/)).toBeVisible();
  expect(screen.getByText(/45 minutes/)).toBeVisible();
  expect(screen.queryByText(/Compare inventory days/)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Turn on" }));
  expect(confirm).toHaveBeenCalledExactlyOnceWith({ loupist_id: loupistId, task_id: next.id, expected_revision: next.revision });
});

it.each(["Turn on", "Not now"] as const)("removes a proposal from the tray and the sidebar together after %s", async (action) => {
  const user = userEvent.setup();
  const { bridge, task } = await proposed();
  const item = { kind: "proposal" as const, recordId: task.id, loupistId, loupistName: "Research", title: task.title, atMs: 0 };
  const { SidebarProvider } = await import("../ui/sidebar");
  const { NeedsAttention } = await import("../app/NeedsAttention");
  render(<SidebarProvider>
    <NeedsAttention items={[item]} onOpen={vi.fn()} />
    <BotNeedsYou items={[item]} bridge={bridge} loupistId={loupistId} onOpen={vi.fn()} onAsk={vi.fn()} />
  </SidebarProvider>);
  expect(await screen.findAllByText("Turn on Compare inventory days?")).toHaveLength(2);
  await waitFor(() => expect(screen.getByRole("button", { name: action })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: action }));
  await waitFor(() => expect(screen.queryByText("Turn on Compare inventory days?")).not.toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Turn on" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Not now" })).not.toBeInTheDocument();
});

it("discards a declined routine and shows the confirmed state after a reload", async () => {
  const user = userEvent.setup();
  const first = await proposed();
  const { unmount } = render(first.view());
  await user.click(await screen.findByRole("button", { name: "Discard" }));
  expect(await screen.findByText("Discarded")).toBeVisible();
  expect(await first.bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: first.task.id })).toBeNull();
  unmount();

  const second = await proposed();
  await second.bridge.scheduledTaskConfirm({ loupist_id: loupistId, task_id: second.task.id, expected_revision: second.task.revision });
  render(second.view());
  expect(await screen.findByText("Active")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Turn on" })).not.toBeInTheDocument();
});

it("restores a declined Bot proposal during the visit and removes it if still declined when the visit ends", async () => {
  const user = userEvent.setup();
  const { bridge, task, receipt } = await proposed();
  bridge.installScheduledTask({ ...task, report: "when_met" });
  const scoping = { bridge, loupistId, threadId: "bot", surface: "bot" as const, theme: "light" as const, active: true };
  const closeVisit = (loupist_id: string, visit: number) => { void bridge.scheduledProposalVisitEnd({ loupist_id, visit }); };
  function Bot({ present }: { present: boolean }) {
    useLoupistVisit(loupistId, present, closeVisit);
    const tasks = useBotScheduleTasks(bridge, loupistId, "bot");
    return <ChatExecutionProvider value={scoping}>
      <BotScheduleTasks.Provider value={tasks}><MessageSchedules receipts={[receipt]} /></BotScheduleTasks.Provider>
    </ChatExecutionProvider>;
  }
  const { rerender } = render(<Bot present />);
  await user.click(await screen.findByRole("button", { name: "Not now" }));
  expect(await screen.findByText("Not turned on")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Undo" }));
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeVisible();
  expect((await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id }))?.status).toBe("paused");
  await user.click(screen.getByRole("button", { name: "Not now" }));
  await screen.findByRole("button", { name: "Undo" });
  rerender(<Bot present={false} />);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument());
  expect(await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id })).toBeNull();
});

it("shows a restored proposal in Needs attention after Undo", async () => {
  const user = userEvent.setup();
  const { bridge, task, receipt } = await proposed();
  const item = { kind: "proposal" as const, recordId: task.id, loupistId, loupistName: "Research", title: task.title, atMs: 0 };
  const scoping = { bridge, loupistId, threadId: "bot", surface: "bot" as const, theme: "light" as const, active: true };
  const closeVisit = (loupist_id: string, visit: number) => { void bridge.scheduledProposalVisitEnd({ loupist_id, visit }); };
  function Bot() {
    useLoupistVisit(loupistId, true, closeVisit);
    const tasks = useBotScheduleTasks(bridge, loupistId, "bot");
    return <SidebarProvider>
      <NeedsAttention items={[item]} onOpen={vi.fn()} />
      <BotNeedsYou items={[item]} bridge={bridge} loupistId={loupistId} onOpen={vi.fn()} onAsk={vi.fn()} />
      <ChatExecutionProvider value={scoping}>
        <BotScheduleTasks.Provider value={tasks}><MessageSchedules receipts={[receipt]} /></BotScheduleTasks.Provider>
      </ChatExecutionProvider>
    </SidebarProvider>;
  }
  render(<Bot />);
  const attention = "Turn on Compare inventory days?";
  expect(await screen.findAllByText(attention)).toHaveLength(2);
  const card = await screen.findByRole("article", { name: "Scheduled task: Compare inventory days" });
  await user.click(within(card).getByRole("button", { name: "Not now" }));
  expect(await within(card).findByRole("button", { name: "Undo" })).toBeVisible();
  await waitFor(() => expect(screen.queryByText(attention)).not.toBeInTheDocument());
  await user.click(within(card).getByRole("button", { name: "Undo" }));
  expect(await within(card).findByRole("button", { name: "Turn on" })).toBeVisible();
  await waitFor(() => expect(screen.getAllByText(attention)).toHaveLength(2));
});

it("labels a hand-off receipt by the conversation's surface, not its id", () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const receipt: ScheduleReceipt = { task_id: "bot-handoff-abc", title: "Weekly comparison", revision: 1, action: "created", status: "active", schedule: weekly,
    target: { kind: "new_chat" }, next_run_at_ms: null, use_memory: true, update_memory: false, awaiting_confirmation: false };
  const view = (surface: "bot" | "session") => <ChatExecutionProvider value={{ bridge, loupistId, threadId: "any", surface, theme: "light", active: true }}>
    <MessageSchedules receipts={[receipt]} />
  </ChatExecutionProvider>;
  const { rerender } = render(view("session"));
  expect(screen.getByText("Handed to Bot · Active")).toBeVisible();
  rerender(view("bot"));
  expect(screen.queryByText("Active")).toBeNull();
  expect(screen.queryByText(/Handed to Bot/)).toBeNull();
});

const learningProgram = {
  depth: "standard" as const, scope: { connections: "all_enabled" as const, web: false },
  keeps: { sources: true, lens: true, asset_reads: false },
};

function learningTask(patch: Record<string, unknown> = {}) {
  return {
    id: "learn-1", loupist_id: loupistId, kind: "learning", title: "Harbor each weekday", revision: 3,
    prompt: "One\nTwo\nThree\nFour", status: "paused", awaiting_confirmation: true,
    schedule: weekly, target: { kind: "new_chat" }, next_run_at_ms: null, last_run_at_ms: null,
    created_at_ms: 0, updated_at_ms: 0, last_error: null, session_thread_id: null,
    model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: true,
    program: learningProgram, budget: { soft: 8, hard: 12 }, report: "when_new", delivery: { to: "briefing" },
    subjects: [{ name: "Semiconductors" }],
    ...patch,
  };
}

function learningReceipt(task: ReturnType<typeof learningTask>): ScheduleReceipt {
  return {
    task_id: task.id, title: String(task.title), revision: Number(task.revision), action: "created", status: "paused",
    schedule: weekly, target: { kind: "new_chat" }, next_run_at_ms: null, use_memory: true, update_memory: true,
    awaiting_confirmation: true, program: learningProgram, budget: task.budget, subjects: task.subjects,
    report: "when_new", delivery: { to: "briefing" },
  } as ScheduleReceipt;
}

it.each([
  ["with a budget", { budget: { soft: 8, hard: 12 } }],
  ["without a budget", { budget: undefined }],
] as const)("proposes a learning program %s", async (_label, patch) => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask(patch);
  bridge.installScheduledTask(saved as never);
  const confirm = vi.spyOn(bridge, "scheduledTaskConfirm");
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider>);
  const card = await screen.findByRole("article", { name: "Scheduled task: Harbor each weekday" });
  expect(within(card).getByText("Learning program")).toBeVisible();
  expect(within(card).getByText("Waiting for your OK")).toBeVisible();
  // Pending approval shows a compact 2-line preview, with full instructions & technical settings tucked inside collapsed Details.
  expect(await within(card).findByText(/One/, { selector: ".learning-program-brief-preview" })).toBeVisible();
  const details = card.querySelector<HTMLDetailsElement>(".learning-program-details")!;
  expect(details).not.toBeNull();
  expect(details.open).toBe(false);
  expect(within(card).getByText("Details")).toBeVisible();
  expect(within(card).getByText(/06:30|weekday/iu)).toBeVisible();
  expect(within(card).getByText("Semiconductors")).toBeVisible();
  expect(within(card).queryByText(/Each run is a model run/)).toBeNull();
  // Expanding Details reveals secondary settings (and budget when present).
  await userEvent.setup().click(within(card).getByText("Details"));
  expect(details.open).toBe(true);
  expect(within(details).getByText("Standard")).toBeVisible();
  if (patch.budget) expect(within(details).getByText(/12/)).toBeVisible();
  await userEvent.setup().click(within(card).getByRole("button", { name: "Turn on" }));
  expect(confirm).toHaveBeenCalledWith({ loupist_id: loupistId, task_id: "learn-1", expected_revision: 3 });
  // Without a real run record, turning on shows Active rather than falsely claiming a first run started.
  expect(await within(card).findByText("Active")).toBeVisible();
  expect(within(card).queryByText("On · first run started")).toBeNull();
  // Once active, the brief preview leaves the primary summary surface so the card stays compact.
  expect(card.querySelector(".learning-program-brief-preview")).toBeNull();
});

it("declines a learning program and says to turn it on in Schedule", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask();
  bridge.installScheduledTask(saved as never);
  const decline = vi.spyOn(bridge, "scheduledProposalSetDeclined");
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider>);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Not now" }));
  expect(decline).toHaveBeenCalledWith(expect.objectContaining({ loupist_id: loupistId, task_id: "learn-1", declined: true }));
  expect(await screen.findByText("Paused. Turn it on in Schedule.")).toBeVisible();
});

it("says when 20 programs are already on, and when the proposal was replaced or deleted", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask();
  bridge.installScheduledTask(saved as never);
  vi.spyOn(bridge, "scheduledTaskConfirm").mockRejectedValue(new Error("up to 20 learning programs can be active in this Loupist"));
  const open = vi.fn(async () => undefined);
  const capped = render(<OpenProvider open={open}><ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider></OpenProvider>);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Turn on" }));
  expect(await screen.findByText("Up to 20 programs can be active.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Open" })).toBeVisible();
  capped.unmount();

  bridge.installScheduledTask(learningTask({ revision: 4 }) as never);
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider>);
  const replaced = await screen.findByRole("article", { name: "Scheduled task: Harbor each weekday" });
  expect(replaced).toHaveTextContent("A newer revision replaced this program.");
  expect(replaced).toHaveClass("message-schedule");
});

it("says a check tells you when it is met, whatever its report policy, as Schedule does", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const trigger = { script: { path: "checks/fx.py", sha256: "c".repeat(64) }, summary: "EUR/BRL above 6.40", tools: [], args: {} } as never;
  const task = await bridge.proposeScheduledTask({
    loupist_id: loupistId, title: "EUR/BRL above 6.40", prompt: "Tell me when EUR/BRL closes above 6.40.", schedule: weekly,
    target: { kind: "new_chat" }, model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false, status: "active",
  });
  const receipt: ScheduleReceipt = { task_id: task.id, title: task.title, revision: task.revision, action: "created", status: "paused", schedule: weekly,
    target: { kind: "new_chat" }, next_run_at_ms: null, use_memory: true, update_memory: false, awaiting_confirmation: true,
    terms: "Closes above 6.40", report: "every_run", trigger };
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[receipt]} />
  </ChatExecutionProvider>);
  const card = await screen.findByRole("article", { name: "Scheduled task: EUR/BRL above 6.40" });
  const row = (await within(card).findByText("Tells you")).parentElement!;
  expect(within(row).getByText("When the check is met")).toBeVisible();
});

it("names a program's preset in its kicker and states the Loupist's own cap when it is reached", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask({ title: "Bovespa each weekday", program: { ...learningProgram, preset: "market" } });
  bridge.installScheduledTask(saved as never);
  vi.spyOn(bridge, "scheduledTaskConfirm").mockRejectedValue(new Error("up to 7 learning programs can be active in this Loupist"));
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider>);
  const card = await screen.findByRole("article", { name: "Scheduled task: Bovespa each weekday" });
  expect(within(card).getByText("Learning program · Market")).toBeVisible();
  await userEvent.setup().click(within(card).getByRole("button", { name: "Turn on" }));
  expect(await within(card).findByText("Up to 7 programs can be active.")).toBeVisible();
});

it("keeps the plain kicker for a preset this build does not know, never its id", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask({ program: { ...learningProgram, preset: "weather-patterns" } });
  bridge.installScheduledTask(saved as never);
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider>);
  const card = await screen.findByRole("article", { name: "Scheduled task: Harbor each weekday" });
  expect(within(card).getByText("Learning program")).toBeVisible();
  expect(card).not.toHaveTextContent("weather-patterns");
});

it("labels a proposed TriggerCard in Bot as Waiting for your OK instead of Paused", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const task = await bridge.proposeScheduledTask({
    loupist_id: loupistId, title: "Price moves", prompt: "Explain the move.", schedule: weekly,
    target: { kind: "new_chat" }, model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false, status: "active",
  });
  const proposedTrigger = {
    script: { name: "price-band", version: 1, sha256: "ab".repeat(32) },
    summary: "Prices outside 5% band", tools: [], args: {}, state: "proposed", script_state: {},
    evaluations: [], counters: { today: { day: "2026-11-24", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
    approved_versions: [], stale_after_days: 5, reads_per_check: 0,
  };
  const saved = { ...task, status: "paused" as const, awaiting_confirmation: true, trigger: proposedTrigger };
  bridge.installScheduledTask(saved as never);
  const receipt: ScheduleReceipt = {
    task_id: task.id, title: task.title, revision: task.revision, action: "created", status: "paused",
    schedule: weekly, target: { kind: "new_chat" }, next_run_at_ms: null, use_memory: true, update_memory: false,
    awaiting_confirmation: true, trigger: proposedTrigger as never,
  };
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "bot", surface: "bot", theme: "light", active: true }}>
    <BotScheduleTasks.Provider value={{ tasks: new Map([[task.id, saved as never]]), refresh: vi.fn() }}>
      <MessageSchedules receipts={[receipt]} />
    </BotScheduleTasks.Provider>
  </ChatExecutionProvider>);
  const card = await screen.findByRole("article", { name: "Scheduled task: Price moves" });
  expect(within(card).getByText("Waiting for your OK")).toBeVisible();
  expect(within(card).queryByText("Paused")).toBeNull();
});

it("offers Open and Ask Bot to change on an awaiting learning program card and settles NeedsAttention", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask({ id: "learn-settle", title: "Semiconductors weekly" });
  bridge.installScheduledTask(saved as never);
  const open = vi.fn(async () => undefined);
  const onChangeDraft = vi.fn();
  const onChanged = vi.fn();
  const item = { kind: "proposal" as const, recordId: "learn-settle", loupistId, loupistName: "Research", title: "Semiconductors weekly", atMs: 0 };
  const { SidebarProvider } = await import("../ui/sidebar");
  const { NeedsAttention } = await import("../app/NeedsAttention");
  render(<SidebarProvider>
    <NeedsAttention items={[item]} onOpen={vi.fn()} />
    <OpenProvider open={open}>
      <ChatExecutionProvider value={{ bridge, loupistId, threadId: "bot", surface: "bot", theme: "light", active: true }}>
        <BotScheduleTasks.Provider value={{ tasks: new Map([[saved.id, saved as never]]), refresh: onChanged }}>
          <MessageSchedules receipts={[learningReceipt(saved)]} onChangeDraft={onChangeDraft} />
        </BotScheduleTasks.Provider>
      </ChatExecutionProvider>
    </OpenProvider>
  </SidebarProvider>);
  const card = await screen.findByRole("article", { name: "Scheduled task: Semiconductors weekly" });
  expect(await screen.findByText("Turn on Semiconductors weekly?")).toBeVisible();
  await user.click(within(card).getByRole("button", { name: "Open" }));
  expect(open).toHaveBeenCalledWith({ kind: "schedule", taskId: "learn-settle" });
  await user.click(within(card).getByRole("button", { name: "Change" }));
  expect(onChangeDraft).toHaveBeenCalledWith("Change my scheduled task “Semiconductors weekly”: ");
  await user.click(within(card).getByRole("button", { name: "Turn on" }));
  await waitFor(() => expect(screen.queryByText("Turn on Semiconductors weekly?")).not.toBeInTheDocument());
  expect(onChanged).toHaveBeenCalled();
});
