import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../types";
import { botQueuedTurnKey, type ChatSubmission } from "./submission";
import { moveVisibleQueuedItem, researchSessionPendingQueue, withStartingResearchTurn } from "./researchQueue";

const item = (id: string, text: string): ChatSubmission => ({
  id,
  text,
  createdAt: "2026-12-10T00:00:00.000Z",
  privateChat: false,
  modelProfileId: "model",
  thinkingLevel: "off",
  runOptions: {},
  files: [],
  pins: [],
});

const stored = (id: string, content: string): ChatMessage => ({
  id,
  role: "user",
  content,
  created_at: "2026-12-10T00:00:00.000Z",
  status: "complete",
});

describe("research session queue projection", () => {
  it("keeps an actively starting message out of Up next", () => {
    const first = item("start", "Hello");
    const second = item("next", "After this");
    const projected = researchSessionPendingQueue([first, second], "start", false);
    expect(projected.starting).toBe(first);
    expect(projected.pending).toEqual([second]);
  });

  it("puts a paused or offline start back in the queue", () => {
    const first = item("start", "Hello");
    expect(researchSessionPendingQueue([first], "start", true)).toEqual({ pending: [first], starting: undefined });
    expect(researchSessionPendingQueue([first], null, false)).toEqual({ pending: [first], starting: undefined });
  });

  it("moves a visible row past a hidden starting item", () => {
    const queued = [item("A", "First"), item("B", "Starting"), item("C", "Third")];
    const moved = moveVisibleQueuedItem(queued, "C", -1, "B");
    expect(moved.map((entry) => entry.id)).toEqual(["C", "B", "A"]);
    expect(moved[1]).toBe(queued[1]);
    expect(researchSessionPendingQueue(moved, "B", false).pending.map((entry) => entry.id)).toEqual(["C", "A"]);
    expect(moveVisibleQueuedItem(queued, "A", 1, "B").map((entry) => entry.id)).toEqual(["C", "B", "A"]);
    expect(moveVisibleQueuedItem(queued, "C", -1).map((entry) => entry.id)).toEqual(["A", "C", "B"]);
    expect(moveVisibleQueuedItem(queued, "A", -1, "B")).toEqual(queued);
  });

  it("draws the starting turn only until the transcript has its client id", () => {
    const start = item("start", "Hello");
    const drawn = withStartingResearchTurn([], [], start);
    expect(drawn.messages.map((message) => message.content)).toEqual(["Hello"]);
    expect(drawn.messageKeys).toEqual([botQueuedTurnKey("start")]);
    const live = stored(botQueuedTurnKey("start"), "Hello");
    expect(withStartingResearchTurn([live], [live.id], start)).toEqual({ messages: [live], messageKeys: [live.id] });
  });
});
