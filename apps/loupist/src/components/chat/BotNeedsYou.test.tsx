import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AttentionItem } from "../../contracts/attention";
import type { LoupistBridge, ScheduledTaskListItem } from "../../types";
import { BotNeedsYou } from "./BotNeedsYou";

function makeBridge(tasks: ScheduledTaskListItem[]): LoupistBridge {
  return {
    scheduledTasksList: vi.fn(async () => tasks),
    scheduledTaskGet: vi.fn(async ({ task_id }: { task_id: string }) => tasks.find((t) => t.id === task_id) ?? null),
    scheduledTaskSetStatus: vi.fn(async () => ({})),
    scheduledTaskSetDelivery: vi.fn(async () => ({})),
    scheduledTriggerRevert: vi.fn(async () => ({})),
    botOfferAccept: vi.fn(async () => ({})),
    botOfferDismiss: vi.fn(async () => ({})),
    onInboxChanged: vi.fn(() => () => {}),
  } as unknown as LoupistBridge;
}

const triggerTask = (versions: number, error = "HTTP 503 upstream timeout"): ScheduledTaskListItem => ({
  id: `task-v${versions}`,
  loupist_id: "loupist-a",
  kind: "custom",
  title: "Margin watch",
  status: "active",
  revision: 3,
  schedule: { kind: "daily", hour: 8, minute: 0, timezone: "UTC" },
  trigger: {
    approved_versions: Array.from({ length: versions }, (_, i) => ({ version: i + 1 })),
    last: { error },
  },
} as unknown as ScheduledTaskListItem);

it("passes the real trigger error on Ask to fix, hides Revert with < 2 versions, and routes actions through act()", async () => {
  const user = userEvent.setup();
  const singleVersion = triggerTask(1, "API quota exhausted");
  const bridge = makeBridge([singleVersion]);
  const onAsk = vi.fn();
  const item: AttentionItem = {
    kind: "triggerFailing",
    loupistId: "loupist-a",
    loupistName: "Alpha",
    recordId: singleVersion.id,
    title: "Margin watch",
    atMs: 1,
  };
  render(<BotNeedsYou loupistId="loupist-a" items={[item]} bridge={bridge} onOpen={vi.fn()} onAsk={onAsk} />);
  await waitFor(() => expect(bridge.scheduledTasksList).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "Go back" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Ask Bot to fix" }));
  expect(onAsk).toHaveBeenCalledWith(expect.stringContaining("API quota exhausted"));
  expect(onAsk).not.toHaveBeenCalledWith(expect.stringMatching(/Margin watch.*Margin watch/));

  await user.click(screen.getByRole("button", { name: "Pause" }));
  await waitFor(() => expect(bridge.scheduledTaskSetStatus).toHaveBeenCalledWith({
    loupist_id: "loupist-a",
    task_id: singleVersion.id,
    expected_revision: 3,
    status: "paused",
  }));
});

it("shows Revert when >= 2 approved versions exist and settles watchLoud through act()", async () => {
  const user = userEvent.setup();
  const twoVersions = triggerTask(2);
  const loudTask = { ...twoVersions, id: "task-loud", title: "Volume spike" };
  const bridge = makeBridge([twoVersions, loudTask]);
  const items: AttentionItem[] = [
    { kind: "triggerFailing", loupistId: "loupist-a", loupistName: "Alpha", recordId: twoVersions.id, title: "Margin watch", atMs: 1 },
    { kind: "watchLoud", loupistId: "loupist-a", loupistName: "Alpha", recordId: loudTask.id, title: "Volume spike", atMs: 2 },
  ];
  render(<BotNeedsYou loupistId="loupist-a" items={items} bridge={bridge} onOpen={vi.fn()} onAsk={vi.fn()} />);
  const revert = await screen.findByRole("button", { name: "Go back" });
  await user.click(revert);
  await waitFor(() => expect(bridge.scheduledTriggerRevert).toHaveBeenCalledWith({
    loupistId: "loupist-a",
    taskId: twoVersions.id,
    toVersion: 1,
  }));
  await user.click(screen.getByRole("button", { name: "Notify quietly" }));
  await waitFor(() => expect(bridge.scheduledTaskSetDelivery).toHaveBeenCalledWith({
    loupistId: "loupist-a",
    taskId: loudTask.id,
    expectedRevision: 3,
    notify: "digest",
  }));
});
