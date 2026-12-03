import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AssetRow } from "../../contracts/assets";
import type { JournalRecord } from "../../contracts/knowledge";
import type { LoupistBridge, ScheduledTaskListItem } from "../../types";
import { FollowingAhead } from "./FollowingAhead";

const now = new Date(2026, 10, 25, 12).getTime();
const tomorrow = new Date(2026, 10, 26, 9).getTime();
const assets = [{ assetId: "nvda", name: "NVIDIA", reference: null, followedAtMs: 1, createdAtMs: 1 }] as AssetRow[];

const followUp = {
  kind: "custom", id: "follow-up", loupist_id: "loupist", revision: 1, title: "Results", prompt: "",
  schedule: { kind: "once", at_ms: tomorrow }, target: { kind: "new_chat" }, session_thread_id: null,
  model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
  status: "active", next_run_at_ms: tomorrow, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0,
  last_error: null, awaiting_confirmation: false, latest_run: null, preset: "results-follow-up",
  terms: "After the filing", subjects: [{ asset: "nvda" }],
} as ScheduledTaskListItem;

const check = (journalId: string, byDate: string, assetId?: string) => ({
  journalId, loupistId: "loupist", researchId: "", judgment: "Watch the claim", reasoning: "", entities: ["entity-1"],
  archived: false, createdAtMs: 1, updatedAtMs: 1, originChatId: null, inputDigest: "x",
  inputs: { sources: [], worlds: [], lenses: [], earlier: [] },
  check: { claim: journalId === "overdue" ? "Margin falls" : "A claim with no asset", metric: "margin", direction: "below", threshold: 1, byDate },
  thesis: assetId ? { assetId, role: "reason" } : undefined,
}) as JournalRecord;

function bridge(tasks: ScheduledTaskListItem[], journal: JournalRecord[]) {
  return { scheduledTasksList: async () => tasks, journalList: async () => journal, inboxList: vi.fn() } as unknown as LoupistBridge;
}

it("lists a follow-up, an overdue check, a check tied to no asset, and nothing ahead", async () => {
  const onOpenTask = vi.fn();
  const user = userEvent.setup();
  const source = bridge([followUp], [check("overdue", "2026-11-20", "nvda"), check("loose", "2026-11-25")]);
  const view = render(<FollowingAhead bridge={source} loupistId="loupist" assets={assets} now={now} onOpenTask={onOpenTask} />);
  const overdue = await screen.findByRole("region", { name: "Overdue" });
  expect(source.inboxList).not.toHaveBeenCalled();
  expect(within(overdue).getByText("Check due: Margin falls")).toBeVisible();
  expect(within(overdue).getByRole("button", { name: "NVIDIA" })).toBeVisible();
  const tomorrowGroup = screen.getByRole("region", { name: "Tomorrow" });
  expect(within(tomorrowGroup).getByText("Results follow-up runs")).toBeVisible();
  expect(within(tomorrowGroup).getByText("After the filing")).toBeVisible();
  await user.click(within(tomorrowGroup).getByRole("button", { name: "Open" }));
  expect(onOpenTask).toHaveBeenCalledWith("follow-up");
  expect(within(screen.getByRole("region", { name: "Today" })).getByText("Not tied to an asset")).toBeVisible();

  view.rerender(<FollowingAhead bridge={bridge([], [])} loupistId="loupist" assets={assets} now={now} />);
  expect(await screen.findByText("Nothing ahead for the assets you follow. Ask Bot for a results follow-up.")).toBeVisible();
});

it("shows a follow-up's results on their stored day, announced or expected, and keeps its run row (plan 4.4)", async () => {
  const announced = { ...followUp, id: "announced", event: { date: "2026-12-03", precision: "exact" } } as ScheduledTaskListItem;
  const expected = { ...followUp, id: "expected", next_run_at_ms: new Date(2026, 11, 9, 9).getTime(), schedule: { kind: "once", at_ms: new Date(2026, 11, 9, 9).getTime() }, event: { date: "2026-12-08", precision: "estimated" } } as ScheduledTaskListItem;
  render(<FollowingAhead bridge={bridge([announced, expected], [])} loupistId="loupist" assets={assets} now={now} />);
  const results = await screen.findByText(/^Results Dec 3/);
  const day = results.closest("section")!;
  expect(within(day).getByRole("button", { name: "NVIDIA" })).toBeVisible();
  expect(screen.getByText(/^Results expected around Dec 8/)).toBeVisible();
  // Each follow-up still shows when it runs.
  expect(screen.getAllByText("Results follow-up runs")).toHaveLength(2);
  expect(within(screen.getByRole("region", { name: "Tomorrow" })).getByText("Results follow-up runs")).toBeVisible();
});
