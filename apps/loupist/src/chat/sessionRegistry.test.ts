import { MockLoupistBridge } from "../bridge/mockBridge";
import type { ChatThread, LoupistWorkspace } from "../types";
import { fromLoupistUIMessage, toLoupistUIMessage } from "./ai-sdk";
import { ChatSessionRegistry } from "./sessionRegistry";
import { completedRun } from "../test/streamFixtures";

const thread = (id: string): ChatThread => ({ id, loupist_id: "loupist-quality", title: id, use_memory: false, update_memory: false, messages: [], updated_at: "2026-08-12T00:00:00.000Z" });
const handlers = () => ({ onArtifact: vi.fn(), onMessages: vi.fn(), onStatus: vi.fn(), onTitle: vi.fn() });
const body = (threadId: string) => ({ body: { loupist_id: "loupist-quality", thread_id: threadId, privateChat: true, model_profile_id: "model-test", thinking_level: "medium", run_options: {} } });
const terminal = { created_at: "2026-08-12T00:00:01.000Z",
  execution_model: { profile_id: "model-test", name: "Test model", provider: "test", model: "test-model", thinking_level: "medium", run_options: {} },
  agent_harness: { schema: "loupist-harness/1", mode: "chat" as const, skill_ids: [], capability_ids: [], digest: "a".repeat(64) } };
const assistantOf = (chat: { messages: Parameters<typeof fromLoupistUIMessage>[0][] }) => chat.messages.map(fromLoupistUIMessage).find((message) => message.role === "assistant");

it("does not apply an idle hosted watch's pending stored thread after the view releases it", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const child = thread("released");
  const workspace = await bridge.loupistSelect(child.loupist_id);
  vi.spyOn(bridge, "chatWatch").mockResolvedValue(null);
  let finish!: () => void;
  const read = vi.spyOn(bridge, "loupistSelect").mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ...workspace, threads: [{ ...child, title: "Stale refresh" }] });
  }));
  const onAttachedThread = vi.fn();
  const registry = new ChatSessionRegistry(bridge, { ...handlers(), onAttachedThread });
  registry.ensure(child);
  const release = registry.watchHosted(child.loupist_id, child.id, vi.fn());
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  release();
  finish();
  await vi.waitFor(() => expect(registry.isWatchingHosted(child.loupist_id, child.id)).toBe(false));
  expect(onAttachedThread).not.toHaveBeenCalled();
  registry.dispose();
});

it("preserves a completed retry when a background selection returns older messages, then accepts newer native state", () => {
  const registry = new ChatSessionRegistry(new MockLoupistBridge(), handlers());
  const stale: ChatThread = { ...thread("retried"), messages: [
    { id: "question", role: "user", content: "Please retry", created_at: "2026-08-12T00:00:00.000Z" },
    { id: "failed", role: "assistant", status: "error", content: "Old failure", created_at: "2026-08-12T00:00:01.000Z" },
  ] };
  const chat = registry.ensure(stale);
  const completed: ChatThread["messages"][number] = { id: "retried-answer", role: "assistant", status: "complete", content: "Completed retry", created_at: "2026-08-12T00:00:03.000Z" };
  chat.messages = [stale.messages[0]!, completed].map(toLoupistUIMessage);
  const recovered = registry.reconcile({ ...stale, title: "Canonical title", use_memory: true });
  expect(recovered).toMatchObject({ title: "Canonical title", use_memory: true });
  expect(recovered.messages.at(-1)).toMatchObject(completed);
  const newer = { ...completed, id: "newer-native", content: "Newer native response", created_at: "2026-08-12T00:00:05.000Z" };
  registry.reconcile({ ...stale, messages: [stale.messages[0]!, newer] });
  expect(chat.messages.map(fromLoupistUIMessage).at(-1)).toMatchObject(newer);
  registry.dispose();
});

it("runs two Chats concurrently and keeps progress out of each answer", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "chatSend").mockImplementation(async (request, observer) => {
    const label = request.thread_id;
    observer({ type: "started", run_id: request.run_id });
    observer({ type: "progress", run_id: request.run_id, sequence: 1, progress: { startedAtMs: 1, items: [{ id: `commentary-${label}`, kind: "commentary", text: `${label} live commentary` }], finishedAtMs: null } });
    observer({ type: "completed", ...completedRun, run_id: request.run_id, message_id: `assistant-${label}`, final_text: `Answer for ${label}`, ...terminal });
    return { run_id: request.run_id };
  });
  const registry = new ChatSessionRegistry(bridge, handlers());
  const first = registry.ensure(thread("thread-one"));
  const second = registry.ensure(thread("thread-two"));
  await Promise.all([first.sendMessage({ text: "first" }, body("thread-one")), second.sendMessage({ text: "second" }, body("thread-two"))]);
  expect(assistantOf(first)?.content).toBe("Answer for thread-one");
  expect(assistantOf(second)?.content).toBe("Answer for thread-two");
  registry.dispose();
});

it("applies a delayed deep research outcome to its reply while the next turn streams", async () => {
  const bridge = new MockLoupistBridge();
  const initial = thread("research");
  const workspace = await bridge.loupistSelect(initial.loupist_id);
  let resolveRead!: (value: LoupistWorkspace) => void;
  const read = vi.spyOn(bridge, "loupistSelect").mockReturnValueOnce(new Promise((resolve) => { resolveRead = resolve; }));
  const deep = { limitMs: 900_000, outcome: "limit" as const };
  let finishFollowup!: () => void;
  vi.spyOn(bridge, "chatSend").mockImplementationOnce(async ({ run_id }, emit) => {
    emit({ type: "started", run_id });
    emit({ type: "turn_budget", run_id, budget: { startedAtMs: 1, limitMs: deep.limitMs } });
    emit({ type: "delta", run_id, text: "Findings so far.", settles: "draft-1" });
    emit({ type: "completed", ...completedRun, ...terminal, run_id, message_id: "research-reply", final_text: "Findings so far." });
    return { run_id };
  }).mockImplementationOnce(async ({ run_id }, emit) => {
    emit({ type: "started", run_id });
    emit({ type: "delta", run_id, text: "A second" });
    finishFollowup = () => {
      emit({ type: "delta", run_id, text: " answer." });
      emit({ type: "completed", ...completedRun, ...terminal, run_id, message_id: "follow-up", final_text: "A second answer." });
    };
    return { run_id };
  });
  const callbacks = { ...handlers(), onMessage: vi.fn() };
  const registry = new ChatSessionRegistry(bridge, callbacks);
  const chat = registry.ensure(initial);
  await chat.sendMessage({ text: "Research the inventory trend" }, body(initial.id));
  const [request, reply] = chat.messages;
  const stored = { ...fromLoupistUIMessage(reply), answer_key: undefined, deep };
  const followup = chat.sendMessage({ text: "Check the quarter" }, body(initial.id));
  await vi.waitFor(() => expect(chat.lastMessage && fromLoupistUIMessage(chat.lastMessage)).toMatchObject({ content: "A second", status: "streaming" }));
  const running = chat.lastMessage;
  const other = registry.ensure(thread("another-chat"));

  resolveRead({ ...workspace, threads: [{ ...initial, messages: [fromLoupistUIMessage(request), stored] }] });
  await vi.waitFor(() => expect(assistantOf(chat)).toMatchObject({ deep, answer_key: "draft-1" }));
  expect(chat.messages[0]).toBe(request);
  expect(chat.messages[1].id).toBe(reply.id);
  expect(chat.lastMessage).toBe(running);
  expect(chat.status).toBe("streaming");
  expect(other.messages).toEqual([]);
  expect(callbacks.onMessage).toHaveBeenCalledWith(initial.loupist_id, initial.id, expect.objectContaining({ id: "research-reply", deep }));

  finishFollowup();
  await followup;
  expect(chat.messages.map(fromLoupistUIMessage).at(-1)).toMatchObject({ id: "follow-up", content: "A second answer." });
  expect(read).toHaveBeenCalledOnce();
  registry.dispose();
});

it("replaces streamed partial text with the canonical native error terminal", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "chatSend").mockImplementation(async (request, observer) => {
    observer({ type: "started", run_id: request.run_id });
    observer({ type: "delta", run_id: request.run_id, text: "Partial provider answer." });
    observer({ type: "error", failure_kind: "other", run_id: request.run_id, message: "Response could not be completed.", message_id: "assistant-canonical-error", final_text: "Response could not be completed.", placeholder: true, ...terminal });
    return { run_id: request.run_id };
  });
  const registry = new ChatSessionRegistry(bridge, handlers());
  const chat = registry.ensure(thread("thread-error"));
  // AI SDK reports the terminal failure after applying the native terminal to the transcript.
  await chat.sendMessage({ text: "cause a terminal error" }, body("thread-error")).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(assistantOf(chat)).toMatchObject({ id: "assistant-canonical-error", status: "error", content: "Response could not be completed." });
  registry.dispose();
});

it("keeps the key a settled answer was drawn under when the store refreshes the idle Chat", () => {
  const registry = new ChatSessionRegistry(new MockLoupistBridge(), handlers());
  const stored: ChatThread = { ...thread("settled"), messages: [
    { id: "question", role: "user", content: "How did margins move?", created_at: "2026-08-12T00:00:00.000Z" },
    { id: "native-answer", role: "assistant", status: "complete", content: "Margins fell.", created_at: "2026-08-12T00:00:02.000Z" },
  ] };
  const chat = registry.ensure(stored);
  chat.messages = stored.messages.map((message) => {
    const ui = toLoupistUIMessage(message);
    return message.role === "assistant" ? { ...ui, id: "assistant-local", metadata: { ...ui.metadata, answer_key: "commentary-9" } } : ui;
  });
  registry.reconcile({ ...stored, title: "Refreshed" });
  expect(assistantOf(chat)).toMatchObject({ id: "native-answer", content: "Margins fell.", answer_key: "commentary-9" });
  registry.dispose();
});

it("hydrates deep research outcome on live error and aborted terminals without reload", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const workspace = await bridge.loupistSelect("loupist-quality");
  const failedDeep = { limitMs: 1_800_000, outcome: "failed" as const };
  const stoppedDeep = { limitMs: 900_000, outcome: "stopped" as const };
  vi.spyOn(bridge, "loupistSelect")
    .mockResolvedValueOnce({ ...workspace, threads: [{ ...thread("deep-error"), messages: [{ id: "err-reply", role: "assistant", status: "error", content: "Failed.", created_at: "2026-08-12T00:00:01.000Z", deep: failedDeep }] }] })
    .mockResolvedValueOnce({ ...workspace, threads: [{ ...thread("deep-abort"), messages: [
      { id: "abort-question", role: "user", content: "$deep-research Check inventory", created_at: "2026-08-12T00:00:00.000Z" },
      { id: "abort-reply", role: "assistant", status: "aborted", content: "Stopped.", created_at: "2026-08-12T00:00:01.000Z", deep: stoppedDeep },
    ] }] });
  vi.spyOn(bridge, "chatSend")
    .mockImplementationOnce(async ({ run_id }, emit) => {
      emit({ type: "started", run_id });
      emit({ type: "turn_budget", run_id, budget: { startedAtMs: 1, limitMs: failedDeep.limitMs } });
      emit({ type: "error", failure_kind: "other", run_id, message: "Failed.", message_id: "err-reply", final_text: "Failed.", placeholder: true, ...terminal });
      return { run_id };
    })
    .mockImplementationOnce(async ({ run_id }, emit) => {
      emit({ type: "started", run_id });
      emit({ type: "turn_budget", run_id, budget: { startedAtMs: 1, limitMs: stoppedDeep.limitMs } });
      emit({ type: "aborted", run_id });
      return { run_id };
    });
  const callbacks = { ...handlers(), onMessage: vi.fn() };
  const registry = new ChatSessionRegistry(bridge, callbacks);
  const errChat = registry.ensure(thread("deep-error"));
  await errChat.sendMessage({ text: "$deep-research Check margins" }, body("deep-error")).catch(() => undefined);
  await vi.waitFor(() => expect(assistantOf(errChat)).toMatchObject({ id: "err-reply", status: "error", deep: failedDeep }));

  const abortChat = registry.ensure(thread("deep-abort"));
  await abortChat.sendMessage({ text: "$deep-research Check inventory" }, body("deep-abort")).catch(() => undefined);
  await vi.waitFor(() => expect(assistantOf(abortChat)).toMatchObject({ id: "abort-reply", status: "aborted", deep: stoppedDeep }));
  registry.dispose();
});

it("does not bind an earlier finished Deep Research reply onto a later aborted run whose terminal lacks a canonical ID", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const workspace = await bridge.loupistSelect("loupist-quality");
  const finishedDeep = { limitMs: 900_000, outcome: "finished" as const };
  const earlierMessages: ChatThread["messages"] = [
    { id: "u-first", role: "user", content: "$deep-research First topic", created_at: "2026-08-12T00:00:00.000Z" },
    { id: "a-first", role: "assistant", status: "complete", content: "Finished first report.", created_at: "2026-08-12T00:05:00.000Z", deep: finishedDeep },
  ];
  const initial: ChatThread = { ...thread("deep-two-runs"), messages: earlierMessages };
  // Simulate native abort persistence failure: SQLite still holds only the earlier finished turn.
  const read = vi.spyOn(bridge, "loupistSelect").mockResolvedValueOnce({ ...workspace, threads: [initial] });
  vi.spyOn(bridge, "chatSend").mockImplementationOnce(async ({ run_id }, emit) => {
    emit({ type: "started", run_id });
    emit({ type: "turn_budget", run_id, budget: { startedAtMs: 1, limitMs: 900_000 } });
    emit({ type: "aborted", run_id });
    return { run_id };
  });
  const callbacks = { ...handlers(), onMessage: vi.fn() };
  const registry = new ChatSessionRegistry(bridge, callbacks);
  const chat = registry.ensure(initial);
  await chat.sendMessage({ text: "$deep-research Second topic" }, body(initial.id)).catch(() => undefined);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  await new Promise((resolve) => setTimeout(resolve, 0));

  const projected = chat.messages.map(fromLoupistUIMessage);
  expect(projected).toHaveLength(4);
  expect(projected[1]).toMatchObject({ id: "a-first", status: "complete", content: "Finished first report.", deep: finishedDeep });
  expect(projected[3]).toMatchObject({ status: "aborted" });
  expect(projected[3]!.id).not.toBe("a-first");
  expect(projected[3]!.deep).toBeUndefined();
  expect(callbacks.onMessage).not.toHaveBeenCalled();
  registry.dispose();
});
