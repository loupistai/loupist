import { attentionTransport } from "../../test/attention";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ScheduleTaskControls } from "./ScheduleTaskControls";
import { commandError } from "@/bridge/mock/commandError";
import type { LoupistBridge, ScheduledTask } from "@/types";
import i18n from "@/i18n";

const task = (patch: Partial<ScheduledTask> = {}) => ({
  id: "task-1", loupist_id: "loupist", kind: "custom", title: "Chip news", revision: 3, status: "active", awaiting_confirmation: false,
  next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null, session_thread_id: null,
  ...patch,
}) as unknown as ScheduledTask;

function setup(current: ScheduledTask, bridge: Partial<LoupistBridge> = {}) {
  const calls = {
    scheduledTaskConfirm: vi.fn(async () => current),
    scheduledTaskSetStatus: vi.fn(async () => current), scheduledTaskRunNow: vi.fn(async () => ({})), scheduledTaskDelete: vi.fn(async () => undefined),
  };
  const onChanged = vi.fn(), onDeleted = vi.fn(), onAskHome = vi.fn();
  const host = attentionTransport(current.awaiting_confirmation ? [{
    kind: "proposal", loupistId: current.loupist_id, scope: { loupist: current.loupist_id }, loupistName: "Desk", title: current.title,
    recordId: current.id, expectedRevision: current.revision, atMs: current.updated_at_ms,
  }] : []);
  render(<ScheduleTaskControls bridge={{ ...host.transport, ...calls, ...bridge } as unknown as LoupistBridge} task={current} title="Chip news" running={false} onChanged={onChanged} onDeleted={onDeleted} onAskHome={onAskHome} />);
  return { calls, onChanged, onDeleted, onAskHome, user: userEvent.setup() };
}

it("confirms the displayed proposal revision from the task detail without offering Run now", async () => {
  const { calls, user } = setup(task({ status: "paused", awaiting_confirmation: true }));
  expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  await user.click(await screen.findByRole("button", { name: "Turn on" }));
  expect(calls.scheduledTaskConfirm).toHaveBeenCalledExactlyOnceWith({
    loupist_id: "loupist", task_id: "task-1", expected_revision: 3, snapshot_epoch: "test-host", snapshot_revision: 1,
  });
  expect(calls.scheduledTaskSetStatus).not.toHaveBeenCalled();
});

it("pauses, runs once and deletes a task with the host commands, without a model call", async () => {
  const { calls, onChanged, onDeleted, user } = setup(task());
  await user.click(screen.getByRole("button", { name: "Pause" }));
  expect(calls.scheduledTaskSetStatus).toHaveBeenCalledWith({ loupist_id: "loupist", task_id: "task-1", expected_revision: 3, status: "paused" });
  await user.click(screen.getByRole("button", { name: "Run now" }));
  expect(calls.scheduledTaskRunNow).toHaveBeenCalledWith({ loupist_id: "loupist", task_id: "task-1" });
  expect(onChanged).toHaveBeenCalledTimes(2);
  await user.click(screen.getByRole("button", { name: "More actions for Chip news" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete “Chip news”?" });
  expect(dialog).toHaveAccessibleDescription(/Its run history .* are deleted with it.*Summaries already delivered to Bot stay, without a link to the run\./);
  expect(calls.scheduledTaskDelete).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect(calls.scheduledTaskDelete).toHaveBeenCalledWith({ loupist_id: "loupist", task_id: "task-1", expected_revision: 3 });
  expect(onDeleted).toHaveBeenCalledOnce();
});

it("explains what happens to run history and Bot summaries in Korean", async () => {
  await i18n.changeLanguage("ko");
  try {
    const { user } = setup(task());
    await user.click(screen.getByRole("button", { name: "Chip news 더 보기" }));
    await user.click(await screen.findByRole("menuitem", { name: "삭제…" }));
    const dialog = await screen.findByRole("dialog", { name: "“Chip news” 작업을 삭제하시겠습니까?" });
    expect(dialog).toHaveAccessibleDescription(/실행 기록과 .* 함께 삭제됩니다.*이미 봇에 전달된 요약은 남지만 실행으로 가는 링크는 없어집니다\./);
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("offers regular controls on a paused legacy task and shows a resume failure", async () => {
  const { calls, user } = setup(task({ kind: "briefing", status: "paused" }), { scheduledTaskSetStatus: vi.fn().mockRejectedValueOnce(new Error("")) as never });
  expect(screen.getByRole("button", { name: /More actions/ })).toBeVisible();
  expect(screen.getByRole("button", { name: "Change in Bot" })).toBeVisible();
  // Paused: Resume is the one filled button.
  expect(screen.getByRole("button", { name: "Resume" })).toHaveAttribute("data-variant", "default");
  await user.click(screen.getByRole("button", { name: "Resume" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't change this task. Try again.");
  expect(calls.scheduledTaskRunNow).not.toHaveBeenCalled();
});

it("requests one run without an override and keeps the delete confirmation", async () => {
  const allowance = setup(task({ kind: "learning", hold: { reason: "allowance", local_day: "2026-11-25", provider: null } }));
  expect(screen.getByRole("button", { name: "Ask Bot to change" })).toBeVisible();
  expect(screen.queryByRole("combobox", { name: "Posts to" })).toBeNull();
  await allowance.user.click(screen.getByRole("button", { name: "Run now" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(allowance.calls.scheduledTaskRunNow).toHaveBeenCalledExactlyOnceWith({ loupist_id: "loupist", task_id: "task-1" });
  await allowance.user.click(screen.getByRole("button", { name: "More actions for Chip news" }));
  await allowance.user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
  expect(await screen.findByRole("dialog", { name: "Delete “Chip news”?" })).toBeVisible();
});

it("shows the actual hold when the host refuses the run and does not submit again", async () => {
  const hold = { reason: "allowance" as const, local_day: "2026-11-25", provider: null };
  const runNow = vi.fn(async (request: { confirm?: boolean }) => {
    if (!request.confirm) throw commandError("conflict", "Run now needs confirmation because background work is held.", { action: "ask_first", hold });
    return {};
  });
  const { user, onChanged } = setup(task({ kind: "learning" }), { scheduledTaskRunNow: runNow as never });
  await user.click(screen.getByRole("button", { name: "Run now" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Waiting for tomorrow's allowance");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(runNow).toHaveBeenCalledExactlyOnceWith({ loupist_id: "loupist", task_id: "task-1" });
  expect(onChanged).not.toHaveBeenCalled();
});

it("shows a Run now failure that is not a typed refusal", async () => {
  const { user } = setup(task(), { scheduledTaskRunNow: vi.fn().mockRejectedValue(new Error("offline")) as never });
  await user.click(screen.getByRole("button", { name: "Run now" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("offline");
  expect(screen.queryByRole("dialog", { name: "Run now" })).toBeNull();
});



it("hands time and prompt changes to Home as a draft from Delivery and overflow Edit in Bot", async () => {
  const { onAskHome, user } = setup(task());
  expect(screen.getByRole("heading", { level: 3, name: "Delivery" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Change in Bot" }));
  expect(onAskHome).toHaveBeenCalledWith("Change my scheduled task “Chip news”: ");

  await user.click(screen.getByRole("button", { name: "More actions for Chip news" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit in Bot" }));
  expect(onAskHome).toHaveBeenCalledTimes(2);
});

it("omits duplicate Checks and Tells you rows when a live trigger card sits above it", () => {
  setup(task({
    terms: "Prices outside a 5 percent band",
    trigger: { script: { name: "price-band", version: 1, sha256: "ab" }, state: "on", summary: "Prices outside a 5 percent band", tools: [], args: {}, reads_per_check: 0, approved_versions: [] } as never,
  }));
  expect(screen.queryByText("Checks")).toBeNull();
  expect(screen.queryByText("Tells you")).toBeNull();
  expect(screen.getByRole("combobox", { name: "Posts to" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Notifies" })).toBeVisible();
});

it("wires aria-describedby on notification SelectItem options while keeping the trigger text to the short label", async () => {
  const { user } = setup(task({ delivery: { to: "bot", notify: "now" } }));
  const trigger = screen.getByRole("combobox", { name: "Notifies" });
  expect(trigger).toHaveTextContent("Notify right away");
  expect(trigger).not.toHaveTextContent("Send a desktop alert");

  await user.click(trigger);
  const options = await screen.findAllByRole("option");
  expect(options.length).toBeGreaterThanOrEqual(3);
  for (const option of options) {
    const describedBy = option.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const descEl = document.getElementById(describedBy!);
    expect(descEl).not.toBeNull();
    expect(descEl!.textContent?.trim().length).toBeGreaterThan(0);
  }
});
