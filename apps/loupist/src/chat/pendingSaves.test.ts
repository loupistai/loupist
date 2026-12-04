import type { ChatMessage, ChatSaveChangedEvent, ChatSaveState } from "../types";
import { MockLoupistBridge } from "../bridge/mockBridge";
import { PendingSaves, withPendingSaves } from "./pendingSaves";

const save = (runId: string, messageId: string, waiting = true): ChatSaveState => ({
  run_id: runId,
  thread_id: "bot",
  message_id: messageId,
  waiting_for_other_chat: waiting,
  blocking_chat_id: waiting ? "research" : undefined,
  save_activity: { startedAtMs: 1_000, finishedAtMs: null, waitedMs: 0 },
});

const reply = (id: string, status: ChatMessage["status"] = "complete"): ChatMessage => ({
  id, role: "assistant", content: `Answer ${id}.`, created_at: "2026-11-23T00:00:00.000Z", status,
});

function store(listed: ChatSaveState[] = []) {
  let handler: ((event: ChatSaveChangedEvent) => void) | undefined;
  const settled: Array<[string, string, ChatMessage]> = [];
  let read = (): Promise<ChatSaveState[]> => Promise.resolve(listed);
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const saves = new PendingSaves({
    chatSaveRetry: bridge.chatSaveRetry.bind(bridge), chatSaveDiscard: bridge.chatSaveDiscard.bind(bridge), loupistSelect: bridge.loupistSelect.bind(bridge),
    chatSaves: () => read(),
    onChatSaveChanged: (next, ready) => { handler = next; ready?.(); return () => { handler = undefined; }; },
  }, (loupistId, threadId, message) => settled.push([loupistId, threadId, message]));
  const stop = saves.listen();
  return {
    saves, settled, stop,
    active: (owner: string) => [...saves.get(owner, "bot")].filter(([, entry]) => entry.active).map(([id]) => id),
    emit: (event: ChatSaveChangedEvent) => handler?.(event),
    reads: (next: () => Promise<ChatSaveState[]>) => { read = next; },
  };
}

it("follows each reply's wait and hands its stored receipt over when it resolves", () => {
  const { saves, settled, emit, active } = store();
  const seen = vi.fn();
  saves.subscribe(seen);
  emit({ loupist_id: "a", thread_id: "bot", message_id: "r1", run_id: "run-1", pending: save("run-1", "r1") });
  emit({ loupist_id: "a", thread_id: "bot", message_id: "r2", run_id: "run-2", pending: save("run-2", "r2") });
  expect(active("a")).toEqual(["r1", "r2"]);
  expect(saves.get("b", "bot").size).toBe(0);

  const stored = { ...reply("r1"), memory_update: { status: "no_change" as const, commitId: null, changes: [], skipReason: "user" as const } };
  emit({ loupist_id: "a", thread_id: "bot", message_id: "r1", run_id: "run-1", message: stored });
  expect(active("a")).toEqual(["r2"]);
  expect(settled).toEqual([["a", "bot", stored]]);
  // A late wait of the resolved save does not bring it back.
  emit({ loupist_id: "a", thread_id: "bot", message_id: "r1", run_id: "run-1", pending: save("run-1", "r1") });
  expect(active("a")).toEqual(["r2"]);
  expect(seen).toHaveBeenCalledTimes(3);
});

it("applies a Bot card update during a save and keeps its terminal receipt when the events cross", () => {
  const { emit, active, settled } = store();
  const target = { loupist_id: "a", thread_id: "bot", message_id: "r1", generation: 1 };
  const waiting = { ...reply("r1"), saveGeneration: 1, pendingSave: "pending" as const };
  const ask = { id: "ask", question: "Review this source?", options: [{ label: "Yes" }, { label: "No" }],
    recommended: 0, choice: 0, createdAtMs: 10, expiresAtMs: 20 };
  emit({ ...target, run_id: "writer", pending: save("writer", "r1") });
  emit({ ...target, run_id: "", message: { ...waiting, ask } });
  expect(active("a")).toEqual(["r1"]);
  expect(settled.at(-1)?.[2].ask).toEqual(ask);
  emit({ ...target, run_id: "writer", message: { ...reply("r1"), pendingSaveReason: "discarded", saveGeneration: 1 } });
  emit({ ...target, run_id: "", message: { ...waiting, ask } });
  expect(settled.at(-1)?.[2]).toMatchObject({ ask, pendingSaveReason: "discarded", pendingSave: undefined });
  expect(active("a")).toEqual([]);
});

it("reads the saves Rust lists after a reload, without undoing a change that arrived meanwhile", async () => {
  const { saves, emit, reads, active } = store();
  let answer: (saves: ChatSaveState[]) => void = () => {};
  reads(() => new Promise((resolve) => { answer = resolve; }));
  const hydrated = saves.hydrate("a");
  await Promise.resolve();
  // While the read is out, one save resolves and another reports a newer wait.
  emit({ loupist_id: "a", thread_id: "bot", message_id: "r1", run_id: "run-1", message: reply("r1") });
  const newer = save("run-2", "r2", false);
  emit({ loupist_id: "a", thread_id: "bot", message_id: "r2", run_id: "run-2", pending: newer });
  answer([save("run-1", "r1"), save("run-2", "r2"), save("run-3", "r3")]);
  await hydrated;
  expect(active("a").sort()).toEqual(["r2", "r3"]);
  expect(saves.get("a", "bot").get("r2")?.active).toMatchObject(newer);
});

it("shows a pending save on its stored reply as the live saving state", () => {
  const pending = new Map([["r1", { active: save("run-1", "r1") }], ["r2", { active: save("run-2", "r2") }]]);
  const [first, second, live] = withPendingSaves([reply("r1"), { ...reply("r2"), progress: { startedAtMs: 10, finishedAtMs: 20, items: [] } }, reply("r3", "streaming")], pending);
  expect(first!.memorySaving).toEqual({ run_id: "run-1", waiting_for_other_chat: true, blocking_chat_id: "research" });
  expect(first!.progress?.saveActivity).toEqual(save("run-1", "r1").save_activity);
  expect(second!.progress).toMatchObject({ startedAtMs: 10, finishedAtMs: 20, saveActivity: { startedAtMs: 1_000 } });
  expect(live!.memorySaving).toBeUndefined();
  const unchanged = [reply("r9")];
  expect(withPendingSaves(unchanged, new Map())).toBe(unchanged);
});

const chat = (owner: string, thread: string, message: ChatMessage) => ({
  loupist_id: owner, id: thread, title: "", messages: [message], updated_at: message.created_at, use_memory: true, update_memory: true,
});

it("scopes generations and attempts to a reply, including identical reply and run IDs in other Chats", async () => {
  const { saves, emit, settled } = store();
  const request = { loupist_id: "a", thread_id: "bot", message_id: "shared" };
  const durable: ChatMessage = { ...reply("shared"), pendingSave: "pending", saveGeneration: 1 };
  saves.reconcile(chat("a", "bot", durable));
  const current = { ...request, run_id: "retry", generation: 4 };
  emit({ ...current, pending: { ...save("retry", "shared"), generation: 4 } });
  emit({ ...request, run_id: "first", generation: 2, message: { ...durable, saveGeneration: 2 } });
  expect(settled).toHaveLength(0);
  for (const [owner, thread] of [["a", "other"], ["b", "bot"]]) {
    emit({ ...current, loupist_id: owner, thread_id: thread, pending: { ...save("retry", "shared"), thread_id: thread } });
    expect(saves.get(owner, thread).get("shared")?.active?.run_id).toBe("retry");
  }
  const final = { ...reply("shared"), pendingSaveReason: "discarded" as const, saveGeneration: 5 };
  emit({ ...current, generation: 5, message: final });
  emit({ ...current, pending: save("retry", "shared") });
  const stale = saves.reconcile(chat("a", "bot", { ...durable, feedback: { rating: "up", correction: null, updatedAt: 11 } }));
  expect(stale.messages[0]).toMatchObject({ saveGeneration: 5, pendingSaveReason: "discarded", feedback: { updatedAt: 11 } });
  expect(stale.messages[0].pendingSave).toBeUndefined();
  expect(saves.get("a", "bot").get("shared")?.active).toBeUndefined();
  expect(saves.get("a", "other").get("shared")?.active).toBeDefined();
  expect(saves.get("b", "bot").get("shared")?.active).toBeDefined();
});

it("waits for a confirmed subscription before listing and clears activity absent from a fresh host list", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  let attached!: () => void;
  vi.spyOn(bridge, "onChatSaveChanged").mockImplementation((_handler, ready) => { attached = ready!; return () => {}; });
  const list = vi.spyOn(bridge, "chatSaves").mockResolvedValueOnce([save("run", "shared")]).mockResolvedValueOnce([]);
  const store = new PendingSaves(bridge, vi.fn());
  store.listen();
  const first = store.hydrate("a");
  await Promise.resolve();
  expect(list).not.toHaveBeenCalled();
  attached();
  await first;
  expect(store.get("a", "bot").get("shared")?.active?.run_id).toBe("run");
  await store.hydrate("a");
  expect(store.get("a", "bot").get("shared")?.active).toBeUndefined();
});

it("coalesces actions and recovers a missed reset event from the host even on a failed command", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = "loupist-quality";
  const workspace = await bridge.loupistSelect(owner);
  const request = { loupist_id: owner, thread_id: "bot", message_id: "shared" };
  const settled = vi.fn();
  const saves = new PendingSaves(bridge, settled);
  saves.listen();
  let reject!: (reason: Error) => void;
  const retry = vi.spyOn(bridge, "chatSaveRetry").mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  const stored: ChatMessage = { ...reply("shared"), pendingSave: "not_kept", pendingSaveReason: "reset", saveGeneration: 3 };
  const read = vi.spyOn(bridge, "loupistSelect").mockResolvedValue({ ...workspace, threads: [chat(owner, "bot", stored)] });
  const list = vi.spyOn(bridge, "chatSaves").mockResolvedValue([]);
  const task = saves.act(request, "retry");
  expect(saves.act(request, "retry")).toBe(task);
  expect(retry).toHaveBeenCalledExactlyOnceWith(request);
  reject(new Error("pending_save_reset"));
  await expect(task).rejects.toThrow("pending_save_reset");
  expect(read).toHaveBeenCalledExactlyOnceWith(owner);
  expect(list).toHaveBeenCalledExactlyOnceWith({ loupist_id: owner });
  expect(settled).toHaveBeenCalledExactlyOnceWith(owner, "bot", stored);
});

it("restores a live checkpoint's writer from its list and accepts a legacy completion for that exact attempt", async () => {
  const live = { ...reply("same"), saveGeneration: 1,
    memory_update: { status: "no_change" as const, commitId: null, changes: [], skipReason: "interrupted" as const } };
  const { saves, emit, settled } = store([{ ...save("live-run", live.id), generation: 1 }]);
  saves.reconcile(chat("a", "bot", live));
  await saves.hydrate("a");
  expect(withPendingSaves([live], saves.get("a", "bot"))[0].memorySaving?.run_id).toBe("live-run");
  const completed = { ...reply("same"), memory_update: { status: "no_change" as const, commitId: null, changes: [] } };
  const event = { loupist_id: "a", thread_id: "bot", message_id: live.id, message: completed };
  emit({ ...event, run_id: "other-run" });
  expect(settled).toHaveLength(0);
  emit({ ...event, run_id: "live-run" });
  expect(settled[0][2]).toMatchObject({ saveGeneration: 1, memory_update: completed.memory_update });
  expect(saves.get("a", "bot").get(live.id)?.active).toBeUndefined();
  expect(saves.reconcile(chat("a", "bot", live)).messages[0].memory_update).toEqual(completed.memory_update);
});

it("gets the latest receipt on focus when a reply disappeared from the queue while the window was away", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = "loupist-quality";
  const workspace = await bridge.loupistSelect(owner);
  const replyId = "missed";
  const settled = vi.fn();
  const saves = new PendingSaves(bridge, settled);
  saves.listen();
  const durable: ChatMessage = { ...reply(replyId), pendingSave: "pending", saveGeneration: 2 };
  saves.reconcile(chat(owner, "bot", durable));
  const final: ChatMessage = { ...reply(replyId), pendingSaveReason: "discarded", saveGeneration: 4 };
  vi.spyOn(bridge, "loupistSelect").mockResolvedValue({ ...workspace, threads: [chat(owner, "bot", final)] });
  await saves.refreshWaiting(owner);
  expect(settled).toHaveBeenCalledExactlyOnceWith(owner, "bot", final);
  expect(withPendingSaves([durable], saves.get(owner, "bot"))[0]).toMatchObject({ pendingSaveReason: "discarded", saveGeneration: 4 });
});

it("keeps a host reset terminal when a failed action refetch still returns the pending checkpoint", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = "loupist-quality";
  const workspace = await bridge.loupistSelect(owner);
  const checkpoint: ChatMessage = { ...reply("reply"), pendingSave: "pending", saveGeneration: 2 };
  const thread = chat(owner, "chat", checkpoint);
  const request = { loupist_id: owner, thread_id: thread.id, message_id: checkpoint.id };
  const saves = new PendingSaves(bridge, vi.fn());
  saves.listen();
  saves.reconcile(thread);
  vi.spyOn(bridge, "chatSaveRetry").mockRejectedValue({ code: "pending_save_reset" });
  vi.spyOn(bridge, "loupistSelect").mockResolvedValue({ ...workspace, threads: [thread] });
  await expect(saves.act(request, "retry")).rejects.toMatchObject({ code: "pending_save_reset" });
  const [shown] = withPendingSaves([checkpoint], saves.get(owner, thread.id));
  expect(shown).toMatchObject({ content: checkpoint.content, pendingSave: "not_kept", pendingSaveReason: "reset" });
});

it("does not restore a writer from a slower list after a newer list found the queue empty", async () => {
  const { saves, reads, active } = store();
  let resolve!: (value: ChatSaveState[]) => void;
  reads(() => new Promise(done => { resolve = done; }));
  const slow = saves.hydrate("a");
  await Promise.resolve();
  reads(async () => []);
  await saves.hydrate("a");
  resolve([{ ...save("old", "reply"), generation: 2 }]);
  await slow;
  expect(active("a")).toEqual([]);
});

it("rereads the reply when a writer finishes without attaching its receipt", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = "loupist-quality";
  const workspace = await bridge.loupistSelect(owner);
  const checkpoint: ChatMessage = { ...reply("shared"), pendingSave: "pending", saveGeneration: 1 };
  const stored: ChatMessage = { ...reply("shared"), pendingSave: "not_kept", pendingSaveReason: "expired", saveGeneration: 2 };
  const settled = vi.fn();
  const saves = new PendingSaves(bridge, settled);
  saves.listen();
  saves.reconcile(chat(owner, "bot", checkpoint));
  const scope = { loupist_id: owner, thread_id: "bot", message_id: stored.id, run_id: "run", generation: 1 };
  saves.apply({ ...scope, pending: { ...save("run", stored.id), generation: 1 } });
  const read = vi.spyOn(bridge, "loupistSelect").mockResolvedValue({ ...workspace, threads: [chat(owner, "bot", stored)] });
  saves.apply(scope);
  expect(saves.get(owner, "bot").get(stored.id)?.receipt?.pendingSave).toBe("pending");
  await vi.waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(owner, "bot", stored));
  expect(read).toHaveBeenCalledExactlyOnceWith(owner);
  expect(saves.get(owner, "bot").get(stored.id)?.receipt?.pendingSaveReason).toBe("expired");
});
