import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../types";
import { botQueuedTurnKey, type ChatSubmission } from "./submission";
import { researchSessionPendingQueue, withStartingResearchTurn } from "./researchQueue";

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

  it("draws the starting turn only until the transcript has its client id", () => {
    const start = item("start", "Hello");
    const drawn = withStartingResearchTurn([], [], start);
    expect(drawn.messages.map((message) => message.content)).toEqual(["Hello"]);
    expect(drawn.messageKeys).toEqual([botQueuedTurnKey("start")]);
    const live = stored(botQueuedTurnKey("start"), "Hello");
    expect(withStartingResearchTurn([live], [live.id], start)).toEqual({ messages: [live], messageKeys: [live.id] });
  });
});
