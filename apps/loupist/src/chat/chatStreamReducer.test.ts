import i18n from "@/i18n";
import { createAbortRetrier, createBufferedEventPipe } from "./ai-sdk";
import { createChatStreamState, reduceChatStreamEvent, type ChatStreamState } from "./chatStreamReducer";
import type { ChatProgressItem, ChatStreamEvent } from "../types";

const now = () => "2026-11-01T00:00:00.000Z";
const options = { runId: "run-1", endOnReset: false, publishArtifacts: true, now };
const tool: ChatProgressItem = {
  id: "tool-1", kind: "tool", toolName: "web_search", category: "web", operation: "search",
  action: "Searched the web", target: null, href: null, status: "running", startedAtMs: 10, finishedAtMs: null,
};
const draft: ChatProgressItem = { id: "draft", kind: "commentary", text: "Finished." };

const play = (events: ChatStreamEvent[], state = createChatStreamState("assistant-1"), reduceOptions = options) => {
  const steps = [];
  let cursor: ChatStreamState = state;
  for (const event of events) {
    const reduced = reduceChatStreamEvent(cursor, event, reduceOptions);
    steps.push(reduced);
    cursor = reduced.state;
  }
  return { steps, state: cursor };
};

const metadata = (chunks: { type: string; messageMetadata?: unknown }[], type = "message-metadata") =>
  chunks.filter((chunk) => chunk.type === type).map((chunk) => chunk.messageMetadata);

describe("chat stream reducer", () => {
  it("applies a trailing patch after delta.settles instead of treating the settled commentary as a gap", () => {
    const succeeded = { ...tool, status: "succeeded" as const };
    const { steps, state } = play([
      { type: "started", run_id: "run-1" },
      { type: "progress", run_id: "run-1", sequence: 1, progress: { startedAtMs: 1, finishedAtMs: null, items: [tool, draft] } },
      { type: "delta", run_id: "run-1", text: "Finished.", settles: "draft" },
      { type: "progress_patch", run_id: "run-1", patch: {
        sequence: 2,
        appendText: [{ id: "draft", text: " ignored" }],
        upsertItems: [succeeded],
        finishedAtMs: 40,
      } },
    ]);
    const settled = steps[2]!;
    expect(settled.chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "text-delta", delta: "Finished." }),
      expect.objectContaining({ type: "data-progress", data: expect.objectContaining({ items: [tool] }) }),
    ]));
    expect(settled.state.settledCommentary.has("draft")).toBe(true);
    expect(settled.state.answerKey).toBe("draft");
    expect(state.progressState).toMatchObject({ sequence: 2, progress: { finishedAtMs: 40, items: [succeeded] } });
    expect(steps[3]!.effects).toEqual([{ type: "admit" }]);
  });

  it("does not reopen commentary that settled before the first progress snapshot", () => {
    const succeeded = { ...tool, status: "succeeded" as const };
    const { steps, state } = play([
      { type: "started", run_id: "run-1" },
      { type: "delta", run_id: "run-1", text: "Finished.", settles: "draft" },
      { type: "progress", run_id: "run-1", sequence: 1, progress: { startedAtMs: 1, finishedAtMs: null, items: [tool, draft] } },
      { type: "progress_patch", run_id: "run-1", patch: {
        sequence: 2,
        appendText: [{ id: "draft", text: " ignored" }],
        upsertItems: [succeeded],
        finishedAtMs: 40,
      } },
    ]);
    const snapshot = steps[2]!;
    const reopened = snapshot.chunks.filter((chunk) =>
      chunk.type === "message-metadata"
      && "messageMetadata" in chunk
      && (chunk.messageMetadata as { draft?: { id?: string; settled?: boolean } } | undefined)?.draft?.settled === false);
    expect(reopened).toEqual([]);
    expect(state.draft == null || state.draft.settled).toBe(true);
    expect(state.settledCommentary.has("draft")).toBe(true);
    expect(snapshot.state.progressState?.progress.items).toEqual([tool]);
    expect(state.progressState?.settledIds?.has("draft")).toBe(true);
    expect(state.progressState).toMatchObject({ sequence: 2, progress: { finishedAtMs: 40, items: [succeeded] } });
  });

  it("clears a saving blocker with null when a later saving event names none", () => {
    const { steps } = play([
      { type: "started", run_id: "run-1" },
      { type: "saving", run_id: "run-1", waiting_for_other_chat: true, blocking_chat_id: "chat-b" },
      { type: "saving", run_id: "run-1", waiting_for_other_chat: false },
    ]);
    expect(metadata(steps[1]!.chunks)).toEqual([{
      memorySaving: { run_id: "run-1", waiting_for_other_chat: true, blocking_chat_id: "chat-b" },
    }]);
    expect(steps[1]!.effects).toContainEqual({ type: "saving" });
    expect(metadata(steps[2]!.chunks)).toEqual([{
      memorySaving: { run_id: "run-1", waiting_for_other_chat: false, blocking_chat_id: null },
    }]);
  });

  it("closes on stream_reset only when the watch asked to end, and never admits it", () => {
    const reset: ChatStreamEvent = { type: "stream_reset", run_id: "other-run" };
    const kept = reduceChatStreamEvent(createChatStreamState("assistant-1"), reset, options);
    expect(kept).toMatchObject({ chunks: [], effects: [], state: { finished: false } });
    const ended = reduceChatStreamEvent(createChatStreamState("assistant-1"), reset, { ...options, endOnReset: true });
    expect(ended.effects).toEqual([{ type: "close" }]);
    expect(ended.state.finished).toBe(true);
    expect(ended.chunks).toEqual([]);
  });

  it("ignores another run and stops the marker from counting as answer text", () => {
    const ignored = createChatStreamState("assistant-1");
    const other = reduceChatStreamEvent(ignored, { type: "delta", run_id: "run-2", text: "no" }, options);
    expect(other.effects).toEqual([]);
    expect(other.state).toBe(ignored);
    const { state, steps } = play([{ type: "aborted", run_id: "run-1" }]);
    expect(steps[0]!.chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "text-delta", delta: "Response stopped." }),
      expect.objectContaining({ type: "abort", reason: i18n.t("chat:aiSdk.stoppedByUser") }),
    ]));
    expect(state.answerLength).toBe(0);
    expect(state.finished).toBe(true);
    expect(steps[0]!.effects).toEqual([{ type: "admit" }, { type: "close" }]);
  });
});

describe("abort retrier", () => {
  it("retries until the host accepts, and cancel stops a pending retry", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const retrier = createAbortRetrier(() => {
        calls += 1;
        return calls < 3 ? Promise.reject(new Error("busy")) : Promise.resolve();
      }, { maxAttempts: 50, retryMs: 100 });
      retrier.trigger();
      await vi.waitFor(() => expect(calls).toBe(1));
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(() => expect(calls).toBe(2));
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(() => expect(calls).toBe(3));
      await vi.advanceTimersByTimeAsync(500);
      expect(calls).toBe(3);

      let cancelled = 0;
      const stopped = createAbortRetrier(() => {
        cancelled += 1;
        return Promise.reject(new Error("busy"));
      }, { retryMs: 100 });
      stopped.trigger();
      await vi.waitFor(() => expect(cancelled).toBe(1));
      stopped.cancel();
      await vi.advanceTimersByTimeAsync(500);
      expect(cancelled).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("buffered event pipe", () => {
  it("stops a drain when release runs from an earlier event", () => {
    const pipe = createBufferedEventPipe<string>();
    pipe.push("a");
    pipe.push("b");
    pipe.push("c");
    const seen: string[] = [];
    pipe.connect((event) => {
      seen.push(event);
      if (event === "a") pipe.release();
    });
    expect(seen).toEqual(["a"]);
    pipe.push("d");
    expect(seen).toEqual(["a"]);
    pipe.connect((event) => { seen.push(event); });
    pipe.push("e");
    expect(seen).toEqual(["a", "e"]);
  });
});

describe("schedule receipt provenance", () => {
  it.each([
    [1, "created"],
    [2, "viewed"],
  ] as const)("keeps a create action only on its own revision when viewing revision %i", (revision, action) => {
    const created = {
      task_id: "task-1",
      title: "HBM learning",
      revision: 1,
      action: "created" as const,
      status: "paused" as const,
      schedule: { kind: "weekly" as const, days: [1], hour: 9, minute: 0, timezone: "Asia/Seoul" },
      target: { kind: "new_chat" as const },
      next_run_at_ms: null,
      use_memory: true,
      update_memory: true,
      awaiting_confirmation: true,
    };
    const { steps } = play([
      { type: "schedule", run_id: "run-1", receipt: created },
      { type: "schedule", run_id: "run-1", receipt: { ...created, revision, action: "viewed" } },
      { type: "schedule", run_id: "run-1", receipt: { ...created, revision: 2, action: "updated" } },
      { type: "schedule", run_id: "run-1", receipt: { ...created, revision: 2, action: "viewed" } },
    ]);
    const scheduleChunks = steps.flatMap(({ chunks }) => chunks.filter((chunk) => chunk.type === "data-schedule"));
    expect(scheduleChunks).toEqual([
      { type: "data-schedule", id: "task-1", data: created },
      { type: "data-schedule", id: "task-1", data: { ...created, revision, action } },
      { type: "data-schedule", id: "task-1", data: { ...created, revision: 2, action: "updated" } },
      { type: "data-schedule", id: "task-1", data: { ...created, revision: 2, action: "updated" } },
    ]);
  });
});
