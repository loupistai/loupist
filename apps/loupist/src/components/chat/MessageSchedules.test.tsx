import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAttention } from "../../app/useAttention";
import { currentVisit, useLoupistVisit } from "../../app/loupistVisit";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import type { TaskTrigger } from "../../contracts/generated";
import type { ScheduleReceipt } from "../../types";
import { cadenceLabel } from "../briefings/scheduledPresentation";
import { NeedsAttention } from "../app/NeedsAttention";
import { SidebarProvider } from "../ui/sidebar";
import { BotScheduleTasks, useBotScheduleTasks } from "./BotScheduleTasks";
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

function BotReceipt({ bridge, receipt }: { bridge: MockLoupistBridge; receipt: ScheduleReceipt }) {
  const tasks = useBotScheduleTasks(bridge, loupistId);
  return <ChatExecutionProvider value={{ bridge, loupistId, threadId: "bot", surface: "bot", theme: "light", active: true }}>
    <BotScheduleTasks.Provider value={tasks}><MessageSchedules receipts={[receipt]} /></BotScheduleTasks.Provider>
  </ChatExecutionProvider>;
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
  // Simulate an edit that committed before an inbox notification reached this card.
  vi.spyOn(bridge, "onAttentionChanged").mockImplementation((_handler, ready) => { ready(); return () => {}; });
  render(view());
  const button = await screen.findByRole("button", { name: "Turn on" });
  bridge.installScheduledTask({ ...task, revision: task.revision + 1, prompt: "A different check" });
  await user.click(button);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    loupist_id: loupistId, task_id: task.id, expected_revision: task.revision,
  }));
  expect((await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id }))?.status).toBe("paused");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Turn on" })).not.toBeInTheDocument());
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
  function Bot({ present }: { present: boolean }) {
    useLoupistVisit(loupistId, present, bridge);
    const tasks = useBotScheduleTasks(bridge, loupistId);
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
  const { bridge, receipt } = await proposed();
  const scoping = { bridge, loupistId, threadId: "bot", surface: "bot" as const, theme: "light" as const, active: true };
  function Bot() {
    const items = useAttention(bridge);
    useLoupistVisit(loupistId, true, bridge);
    const tasks = useBotScheduleTasks(bridge, loupistId);
    return <SidebarProvider>
      <NeedsAttention count={items.length} onOpen={vi.fn()} />
      <ChatExecutionProvider value={scoping}>
        <BotScheduleTasks.Provider value={tasks}><MessageSchedules receipts={[receipt]} /></BotScheduleTasks.Provider>
      </ChatExecutionProvider>
    </SidebarProvider>;
  }
  render(<Bot />);
  const attention = /Needs you · 1/i;
  expect(await screen.findByRole("button", {name: attention})).toBeVisible();
  const card = await screen.findByRole("article", { name: "Scheduled task: Compare inventory days" });
  await user.click(within(card).getByRole("button", { name: "Not now" }));
  expect(await within(card).findByRole("button", { name: "Undo" })).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("button", {name: attention})).not.toBeInTheDocument());
  await user.click(within(card).getByRole("button", { name: "Undo" }));
  expect(await within(card).findByRole("button", { name: "Turn on" })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", {name: attention})).toBeVisible());
});

it("restores a declined proposal from Research without dismissing it", async () => {
  const { bridge, task, view } = await proposed();
  function Research() {
    useLoupistVisit(loupistId, true, bridge);
    return view();
  }
  render(<Research />);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeEnabled();
  const visit = currentVisit(loupistId)!.id;
  await act(async () => bridge.attentionItemDismiss({
    loupist_id: loupistId, kind: "proposal", record_id: task.id, expected_revision: task.revision, visit,
  }));
  const dismiss = vi.spyOn(bridge, "attentionItemDismiss");
  const setDeclined = vi.spyOn(bridge, "scheduledProposalSetDeclined");
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled());
  expect(setDeclined).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loupist_id: loupistId, task_id: task.id, declined: false, visit }));
  expect(dismiss).not.toHaveBeenCalled();
  const restored = await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id });
  expect(restored).toMatchObject({ awaiting_confirmation: true, status: "paused" });
  expect(restored?.declined_in_visit).toBeUndefined();
});

it("offers Deliver quietly on the exact loud-watch occurrence", async () => {
  const { bridge, task, receipt } = await proposed();
  bridge.installScheduledTask({ ...task, awaiting_confirmation: false, status: "active", report: "every_run", delivery: { to: "briefing", notify: "now" } });
  bridge.attentionItems = [{ kind: "watchLoud", loupistId, loupistName: "Desk", recordId: task.id,
    expectedRevision: task.revision, atMs: 105, title: task.title }];
  const dismiss = vi.spyOn(bridge, "attentionItemDismiss");
  render(<BotReceipt bridge={bridge} receipt={receipt} />);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Deliver quietly" }));
  expect(dismiss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    kind: "watchLoud", loupist_id: loupistId, record_id: task.id, occurrence_at_ms: 105, expected_revision: task.revision,
  }));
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
  const turnOn = await within(card).findByRole("button", { name: "Turn on" });
  const later = within(card).getByRole("button", { name: "Not now" });
  expect(turnOn.parentElement).toContainElement(later);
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
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ loupist_id: loupistId, task_id: "learn-1", expected_revision: 3 }));
  // Without a real run record, turning on shows Active rather than falsely claiming a first run started.
  expect(await within(card).findByText("Active")).toBeVisible();
  expect(within(card).queryByText("On · first run started")).toBeNull();
  // Once active, the brief preview leaves the primary summary surface so the card stays compact.
  expect(card.querySelector(".learning-program-brief-preview")).toBeNull();
});

it("discloses the full prompt and all subjects independently before approval", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const prompt = "Read each issuer filing. ".repeat(10) + "\nCheck the last issuer's cash flow.";
  const saved = learningTask({ prompt, subjects: ["First", "Second", "Third", "Fourth", "Fifth"].map(name => ({ name })) });
  bridge.installScheduledTask(saved as never);
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider>);
  const more = await screen.findByRole("button", { name: "Show more" });
  const preview = document.getElementById(more.getAttribute("aria-controls")!)!;
  expect(preview.textContent).toMatch(/…$/u);
  expect(preview).not.toHaveTextContent("cash flow");
  await userEvent.click(more);
  expect(more).toHaveAccessibleName("Show less");
  expect(more).toHaveAttribute("aria-expanded", "true");
  expect(preview.textContent).toBe(prompt);
  const chips = screen.getByRole("button", { name: "Show 2 more subjects" });
  expect(chips).toHaveTextContent("+2");
  expect(screen.queryByText("Fifth")).toBeNull();
  await userEvent.click(chips);
  expect(screen.getByText("Fifth")).toBeVisible();
  expect(chips).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(chips);
  await userEvent.click(more);
  expect(screen.queryByText("Fifth")).toBeNull();
  expect(preview).not.toHaveTextContent("cash flow");
  expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled();
});

it("declines a learning program and says to turn it on in Schedule", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask();
  bridge.installScheduledTask(saved as never);
  const decline = vi.spyOn(bridge, "attentionItemDismiss");
  function Visit() {
    useLoupistVisit(loupistId, true, bridge);
    return <ChatExecutionProvider value={{ bridge, loupistId, threadId: "chat", surface: "session", theme: "light", active: true }}>
      <MessageSchedules receipts={[learningReceipt(saved)]} />
    </ChatExecutionProvider>;
  }
  render(<Visit />);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Not now" }));
  expect(decline).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    loupist_id: loupistId, kind: "proposal", record_id: "learn-1", expected_revision: saved.revision, visit: expect.any(Number),
  }));
  expect(await screen.findByText("Paused. Turn it on in Schedule.")).toBeVisible();
  const paused = await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: saved.id });
  expect(paused?.declined_in_visit).toBe(decline.mock.calls[0]?.[0].visit);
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

async function proposedTrigger() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const task = await bridge.proposeScheduledTask({
    loupist_id: loupistId, title: "Price moves", prompt: "Explain the move.", schedule: weekly,
    target: { kind: "new_chat" }, model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false, status: "active",
  });
  const trigger: TaskTrigger = {
    fire_once: false, script: { name: "price-band", version: 1, sha256: "ab".repeat(32) },
    summary: "Prices outside 5% band", tools: [], args: {}, state: "proposed", script_state: {},
    evaluations: [], counters: { today: { day: "2026-11-24", evaluations: 0, reads: 0, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
    approved_versions: [], stale_after_days: 5, reads_per_check: 0,
  };
  const saved = { ...task, status: "paused" as const, awaiting_confirmation: true, trigger };
  bridge.installScheduledTask(saved);
  const receipt: ScheduleReceipt = {
    task_id: task.id, title: task.title, revision: task.revision, action: "created", status: "paused",
    schedule: weekly, target: { kind: "new_chat" }, next_run_at_ms: null, use_memory: true, update_memory: false,
    awaiting_confirmation: true,
  };
  return { bridge, saved, receipt };
}

it("labels a proposed TriggerCard in Bot as Waiting for your OK instead of Paused", async () => {
  const { bridge, receipt } = await proposedTrigger();
  render(<BotReceipt bridge={bridge} receipt={receipt} />);
  await screen.findByText("Waiting for your OK");
  const card = screen.getByRole("article", { name: "Scheduled task: Price moves" });
  expect(within(card).getByText("Waiting for your OK")).toBeVisible();
  expect(within(card).queryByText("Paused")).toBeNull();
});

it.each(["bot", "session"] as const)("keeps the %s check pending through Test now and turns on the tested revision", async surface => {
  const { bridge, saved, receipt } = await proposedTrigger();
  const approve = vi.spyOn(bridge, "scheduledTriggerApprove");
  render(surface === "bot" ? <BotReceipt bridge={bridge} receipt={receipt} />
    : <ChatExecutionProvider value={{ bridge, loupistId, threadId: "research", surface, theme: "light", active: true }}>
      <MessageSchedules receipts={[receipt]} />
    </ChatExecutionProvider>);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeDisabled();
  await userEvent.click(await screen.findByRole("button", { name: "Test now" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled());
  expect(screen.getByText("Waiting for your OK")).toBeVisible();
  expect(screen.queryByText("Replaced")).not.toBeInTheDocument();
  expect(await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: saved.id })).toMatchObject({
    awaiting_confirmation: true, status: "paused", revision: saved.revision + 1,
  });
  await userEvent.click(screen.getByRole("button", { name: "Turn on" }));
  expect(await screen.findByText("Active")).toBeVisible();
  expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    loupist_id: loupistId, task_id: saved.id, expected_revision: saved.revision + 1,
    version: saved.trigger.script.version, sha256: saved.trigger.script.sha256,
  }));
});

it("offers Open and Ask Bot to change on an awaiting learning program card and settles NeedsAttention", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask({ id: "learn-settle", title: "Semiconductors weekly" });
  bridge.installScheduledTask(saved as never);
  const open = vi.fn(async () => undefined);
  const onChangeDraft = vi.fn();
  const onChanged = vi.fn();
  const { SidebarProvider } = await import("../ui/sidebar");
  const { NeedsAttention } = await import("../app/NeedsAttention");
  function Attention() {
    const items = useAttention(bridge);
    return <SidebarProvider>
      <NeedsAttention count={items.length} onOpen={vi.fn()} />
      <OpenProvider open={open}>
        <ChatExecutionProvider value={{ bridge, loupistId, threadId: "bot", surface: "bot", theme: "light", active: true }}>
          <BotScheduleTasks.Provider value={{ tasks: new Map([[saved.id, saved as never]]), refresh: onChanged }}>
            <MessageSchedules receipts={[learningReceipt(saved)]} onChangeDraft={onChangeDraft} />
          </BotScheduleTasks.Provider>
        </ChatExecutionProvider>
      </OpenProvider>
    </SidebarProvider>;
  }
  render(<Attention />);
  const card = await screen.findByRole("article", { name: "Scheduled task: Semiconductors weekly" });
  expect(await screen.findByRole("button", {name: /Needs you · 1/i})).toBeVisible();
  await user.click(within(card).getByRole("button", { name: "Open" }));
  expect(open).toHaveBeenCalledWith({ kind: "schedule", taskId: "learn-settle" });
  await user.click(within(card).getByRole("button", { name: "Change" }));
  expect(onChangeDraft).toHaveBeenCalledWith("Change my scheduled task “Semiconductors weekly”: ");
  await user.click(within(card).getByRole("button", { name: "Turn on" }));
  await waitFor(() => expect(screen.queryByRole("button", {name: /Needs you · 1/i})).not.toBeInTheDocument());
  expect(onChanged).toHaveBeenCalled();
});

it("refreshes the mounted Research proposal and the global count when Bot confirms an earlier turn", async () => {
  const { bridge, task, view } = await proposed();
  bridge.attentionItems = [{ kind: "proposal", recordId: task.id, loupistId, loupistName: "Research", title: task.title, atMs: task.updated_at_ms }];
  function Attention() {
    const items = useAttention(bridge);
    return <SidebarProvider>
      <NeedsAttention count={items.length} onOpen={vi.fn()} />
    </SidebarProvider>;
  }
  render(<><Attention />{view()}</>);
  const card = await screen.findByRole("article");
  expect(await within(card).findByRole("button", { name: "Turn on" })).toBeEnabled();
  expect(await screen.findByRole("button", {name: /Needs you · 1/i})).toBeVisible();
  await act(async () => {
    await bridge.scheduledTaskConfirm({ loupist_id: loupistId, task_id: task.id, expected_revision: task.revision });
  });
  expect(within(card).getByText("Active")).toBeVisible();
  expect(screen.queryByRole("button", {name: /Needs you · 1/i})).toBeNull();
  expect(within(card).queryByRole("button", { name: "Turn on" })).toBeNull();
});

it("keeps the earlier receipt Replaced after the edited proposal turns on at 08:00", async () => {
  const { bridge, task, receipt } = await proposed();
  const daily = { kind: "daily" as const, hour: 8, minute: 0, timezone: "Asia/Seoul" };
  const edited = { ...task, revision: task.revision + 1, schedule: daily };
  bridge.installScheduledTask(edited);
  const updated: ScheduleReceipt = { ...receipt, action: "updated", revision: edited.revision, schedule: daily };
  function Bot() {
    const tasks = useBotScheduleTasks(bridge, loupistId);
    return <ChatExecutionProvider value={{ bridge, loupistId, threadId: `home-${loupistId}`, surface: "bot", theme: "light", active: true }}>
      <BotScheduleTasks.Provider value={tasks}>
        <div aria-label="Original proposal" role="group"><MessageSchedules receipts={[receipt]} /></div>
        <div aria-label="Edited proposal" role="group"><MessageSchedules receipts={[updated]} /></div>
      </BotScheduleTasks.Provider>
    </ChatExecutionProvider>;
  }
  render(<Bot />);
  const original = within(screen.getByRole("group", { name: "Original proposal" }));
  const current = within(screen.getByRole("group", { name: "Edited proposal" }));
  expect(await original.findByText("Replaced")).toBeVisible();
  expect(current.getByRole("button", { name: "Turn on" })).toBeEnabled();
  await act(async () => {
    await bridge.scheduledTaskConfirm({ loupist_id: loupistId, task_id: task.id, expected_revision: edited.revision });
  });
  expect(current.getByText("Active")).toBeVisible();
  expect(current.getByText(cadenceLabel(daily))).toBeVisible();
  expect(original.getByText("Replaced")).toBeVisible();
});

it("shows Discarded on an open Research learning proposal when Bot dismisses it elsewhere", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saved = learningTask();
  bridge.installScheduledTask(saved as never);
  render(<ChatExecutionProvider value={{ bridge, loupistId, threadId: "research", surface: "session", theme: "light", active: true }}>
    <MessageSchedules receipts={[learningReceipt(saved)]} />
  </ChatExecutionProvider>);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeEnabled();
  await act(async () => { await bridge.scheduledTaskDiscard({ loupist_id: loupistId, task_id: saved.id }); });
  expect(screen.getByText("Discarded")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
});

it("disables equivalent actions and keeps the proposal waiting until the visit write commits", async () => {
  const { bridge, task, receipt } = await proposed();
  const write = bridge.attentionItemDismiss.bind(bridge);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const decline = vi.spyOn(bridge, "attentionItemDismiss").mockImplementation(async request => {
    await gate;
    return write(request);
  });
  const undo = vi.spyOn(bridge, "scheduledProposalSetDeclined");
  function Bot() {
    useLoupistVisit(loupistId, true, bridge);
    const tasks = useBotScheduleTasks(bridge, loupistId);
    return <ChatExecutionProvider value={{ bridge, loupistId, threadId: `home-${loupistId}`, surface: "bot", theme: "light", active: true }}>
      <BotScheduleTasks.Provider value={tasks}><MessageSchedules receipts={[receipt]} /></BotScheduleTasks.Provider>
    </ChatExecutionProvider>;
  }
  render(<Bot />);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByRole("button", { name: "Not now" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeDisabled();
    expect(decline).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => { release(); await gate; });
  }
  expect(screen.getByText("Not turned on")).toBeVisible();
  expect((await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id }))?.declined_in_visit).toEqual(expect.any(Number));
  expect(decline).toHaveBeenCalledTimes(1);
  expect(undo).not.toHaveBeenCalled();
});

it("finishes an accepted visit decline before sweeping the closed visit", async () => {
  const { bridge, task, receipt } = await proposed();
  const dismiss = bridge.attentionItemDismiss.bind(bridge);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(bridge, "attentionItemDismiss").mockImplementation(async request => { await gate; return dismiss(request); });
  const sweep = vi.spyOn(bridge, "scheduledProposalVisitEnd");
  function Bot() {
    useLoupistVisit(loupistId, true, bridge);
    return <BotReceipt bridge={bridge} receipt={receipt} />;
  }
  const { unmount } = render(<Bot />);
  const visit = currentVisit(loupistId)!.id;
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    unmount();
    expect(sweep).not.toHaveBeenCalledWith({ loupist_id: loupistId, visit });
  } finally { await act(async () => { release(); await gate; }); }
  await waitFor(() => expect(sweep).toHaveBeenCalledWith({ loupist_id: loupistId, visit }));
  expect(await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: task.id })).toBeNull();
});

it.each(["watch", "learning program"] as const)("guards inline Bot Not now against an unseen revision of a %s", async kind => {
  const { bridge, task, receipt } = await proposed();
  const program = learningTask({ revision: 4 });
  const displayed = kind === "watch" ? { ...task, revision: 4 } : program as typeof task;
  const displayedReceipt = kind === "watch" ? { ...receipt, revision: 4 } : learningReceipt(program);
  bridge.installScheduledTask(displayed);
  const dismiss = vi.spyOn(bridge, "attentionItemDismiss");
  vi.spyOn(bridge, "onAttentionChanged").mockImplementation((_handler, ready) => { ready(); return () => {}; });
  function Bot() {
    useLoupistVisit(loupistId, true, bridge);
    return <BotReceipt bridge={bridge} receipt={displayedReceipt} />;
  }
  render(<Bot />);
  const notNow = await screen.findByRole("button", { name: "Not now" });
  const visit = currentVisit(loupistId)!.id;
  bridge.installScheduledTask({ ...displayed, revision: 5, prompt: "Updated while the card was open" });
  await userEvent.click(notNow);
  expect(await screen.findByText("Replaced")).toBeVisible();
  const pending = await bridge.scheduledTaskGet({ loupist_id: loupistId, task_id: displayed.id });
  expect(pending).toMatchObject({ revision: 5, awaiting_confirmation: true, status: "paused" });
  expect(pending?.declined_in_visit).toBeUndefined();
  expect(dismiss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    loupist_id: loupistId, kind: "proposal", record_id: displayed.id, expected_revision: 4, visit,
  }));
});
