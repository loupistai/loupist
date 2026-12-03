import { act, renderHook, waitFor } from "@testing-library/react";
import { MockLoupistBridge } from "../bridge/mockBridge";
import { fromLoupistUIMessage } from "../chat/ai-sdk";
import { buildDisplayTimeline } from "../chat/visibleSteers";
import { completedRun } from "../test/streamFixtures";
import type { ChatControlReceipt, ChatMessage, ChatSaveChangedEvent, ChatThread } from "../types";
import { useChatSessions } from "./useChatSessions";

const thread: ChatThread = { id: "thread-noop", loupist_id: "loupist-noop", title: "No-op state update", updated_at: "2026-08-25T00:00:00.000Z", use_memory: true, update_memory: false, messages: [] };

describe("useChatSessions", () => {
  it.each(["released", "still open", "resolving together"] as const)("fences a hosted watch (%s) when a newer workspace deletes its child", async (watch) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const owner = "loupist-quality";
    const workspace = await bridge.loupistSelect(owner);
    const child = { ...thread, id: "research-child", loupist_id: owner };
    const stale = { ...workspace, research_revision: 1, threads: [child] };
    const fresh = { ...workspace, research_revision: 2, threads: [] };
    let finishRead!: () => void;
    const select = vi.spyOn(bridge, "loupistSelect")
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = () => resolve(stale); }))
      .mockResolvedValue(fresh);
    vi.spyOn(bridge, "chatWatch").mockResolvedValue(null);
    const { result } = renderHook(() => useChatSessions(bridge));
    const { chatRegistry } = result.current;
    act(() => {
      result.current.setThreadsForLoupist(owner, [child]);
      chatRegistry.ensure(child);
    });
    const release = chatRegistry.watchHosted(owner, child.id, vi.fn());
    await waitFor(() => expect(select).toHaveBeenCalledOnce());
    await act(async () => {
      if (watch === "released") release();
      if (watch === "resolving together") finishRead();
      const latest = await result.current.readWorkspace(owner);
      result.current.hydrateThreadsForLoupist(owner, latest.threads);
      if (watch !== "resolving together") finishRead();
    });
    await waitFor(() => expect(chatRegistry.isWatchingHosted(owner, child.id)).toBe(false));
    expect(result.current.threadsByLoupist[owner]).toEqual([]);
  });

  it.each(["deleted", "finished"] as const)("fences a late recovery read after a newer workspace shows the child %s", async (outcome) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const owner = "loupist-quality";
    const workspace = await bridge.loupistSelect(owner);
    const child = { ...workspace.threads[0], id: "child", home: false, messages: [],
      research_handoff: { handoffId: "handoff", status: "running" as const, createdAtMs: 1 },
      handoff_run: { handoff_id: "handoff", run_id: "paid-run" } };
    const stale = { ...workspace, threads: [child] }; // A recovery read without a lifecycle revision.
    const settled = { ...child, handoff_run: undefined, research_handoff: { ...child.research_handoff, status: "done" as const } };
    const fresh = { ...workspace, research_revision: 7, threads: outcome === "deleted" ? [] : [settled] };
    let release!: (value: typeof stale) => void;
    const select = vi.spyOn(bridge, "loupistSelect").mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue(fresh);
    vi.spyOn(bridge, "runActivityList").mockResolvedValueOnce([
      { run_id: "paid-run", loupist_id: owner, kind: "chat", target: child.id, started_at_ms: 1 },
    ]).mockResolvedValue([]);
    const { result } = renderHook(() => useChatSessions(bridge));
    await act(() => result.current.runRegistry.hydrateActivities([owner]));
    await waitFor(() => expect(select).toHaveBeenCalledTimes(1));
    await act(async () => {
      const latest = await result.current.readWorkspace(owner);
      result.current.hydrateThreadsForLoupist(owner, latest.threads);
      release(stale);
    });
    await waitFor(() => expect(result.current.runRegistry.getRecoveredChat(owner, child.id)).toBeUndefined());
    expect(result.current.threadsByLoupist[owner]).toEqual(fresh.threads);
  });

  it("discards an in-flight workspace snapshot after a confirmed local deletion at the same revision", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const owner = "loupist-quality";
    const initial = await bridge.loupistSelect(owner);
    const child = initial.threads[0];
    const latest = { ...initial, threads: initial.threads.slice(1) };
    let release!: () => void;
    vi.spyOn(bridge, "loupistSelect").mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(initial); }))
      .mockResolvedValue(latest);
    const { result } = renderHook(() => useChatSessions(bridge));
    act(() => result.current.setThreadsForLoupist(owner, initial.threads));
    const pending = result.current.readWorkspace(owner);
    act(() => result.current.removeDeletedThread(owner, child.id));
    release();
    expect(await pending).toEqual(latest);
  });

  it("does not publish a new state object when a thread updater returns current", () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const { result } = renderHook(() => useChatSessions(bridge));
    act(() => result.current.setThreadsForLoupist(thread.loupist_id, [thread]));
    const currentState = result.current.threadsByLoupist;
    const currentRef = result.current.threadsByLoupistRef.current;
    act(() => result.current.setThreadsForLoupist(thread.loupist_id, (current) => current));
    expect(result.current.threadsByLoupist).toBe(currentState);
    expect(result.current.threadsByLoupistRef.current).toBe(currentRef);
  });

  it.each([true, false])("keeps delivered guidance and corrected Korean answer segments after a detached save (Chat in registry: %s)", async (retainedChat) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let saveChanged!: (event: ChatSaveChangedEvent) => void;
    vi.spyOn(bridge, "onChatSaveChanged").mockImplementation((handler, ready) => { saveChanged = handler; ready?.(); return () => {}; });
    const prefix = "한울정밀 영업이익률 📈";
    const suffix = "재고일수 비교 🧮";
    const offset = new TextEncoder().encode(prefix).length;
    const answer: ChatMessage = { id: "answer", role: "assistant", status: "complete", content: prefix + suffix, created_at: thread.updated_at };
    const memory_update: ChatMessage["memory_update"] = { status: "no_change", commitId: null, changes: [], skipReason: "user" };
    let receipts: ChatControlReceipt[] = [];
    vi.spyOn(bridge, "chatSend").mockImplementationOnce(async ({ run_id }, emit) => {
      receipts = ["현금흐름을 봐 줘.", "공시도 확인해 줘."].map((prompt, index) => ({
        mode: "steer", message_id: `guide-${index}`, prompt, created_at: answer.created_at,
        steering: { clientId: `client-${index}`, runId: run_id, answerId: answer.id, answerByteOffset: offset - 1, deliveryState: "delivered" },
      }));
      emit({ type: "started", run_id });
      emit({ type: "delta", run_id, text: prefix });
      for (const receipt of receipts) emit({ type: "instruction", run_id, receipt });
      emit({
        ...completedRun, type: "completed", run_id, message_id: answer.id, created_at: answer.created_at,
        final_text: answer.content, steering_offsets: Object.fromEntries(receipts.map((item) => [item.message_id, offset])),
        execution_model: { profile_id: "model-test", name: "Test", provider: "test", model: "test", thinking_level: "medium", run_options: {} },
        agent_harness: { schema: "loupist-harness/1", mode: "chat", skill_ids: [], capability_ids: [], digest: "a".repeat(64) },
      });
      return { run_id };
    });
    const { result } = renderHook(() => useChatSessions(bridge));
    const chat = result.current.chatRegistry.ensure(thread);
    await act(async () => {
      result.current.setThreadsForLoupist(thread.loupist_id, [thread]);
      await chat.sendMessage({ text: "Compare margins" }, { body: {
        loupist_id: thread.loupist_id, thread_id: thread.id, privateChat: false, model_profile_id: "model-test", thinking_level: "medium", run_options: {},
      } });
    });
    const shown = () => result.current.threadsByLoupist[thread.loupist_id][0].messages;
    const timeline = (messages: ChatMessage[]) => buildDisplayTimeline(messages, messages.map((message) => message.id))
      .map((entry) => entry.kind === "answer_segment" ? entry.slice.text : entry.message.content);
    const expected = ["Compare margins", prefix, ...receipts.map((receipt) => receipt.prompt), suffix];
    expect(timeline(shown())).toEqual(expected);
    const sdkId = chat.lastMessage?.id;
    if (!retainedChat) act(() => result.current.chatRegistry.remove(thread.loupist_id, thread.id));

    // The saved reply row omits the separate steer rows and their timeline.
    act(() => saveChanged({ loupist_id: thread.loupist_id, thread_id: thread.id, message_id: answer.id,
      run_id: receipts[0].steering.runId, message: { ...answer, memory_update },
    }));

    expect(shown().at(-1)).toMatchObject({ memory_update, delivered_instructions: receipts });
    expect(timeline(shown())).toEqual(expected);
    if (retainedChat) {
      const sdkMessages = chat.messages.map(fromLoupistUIMessage);
      expect(chat.lastMessage?.id).toBe(sdkId);
      expect(sdkMessages.at(-1)).toMatchObject({ memory_update, delivered_instructions: receipts });
      expect(timeline(sdkMessages)).toEqual(expected);
    }
  });
});
