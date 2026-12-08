import { act, fireEvent, renderHook } from "@testing-library/react";
import { MockLoupistBridge } from "../bridge/mockBridge";
import type { ScheduledRun } from "../types";
import { scheduledRunFixture } from "../test/scheduledFixtures";
import { useChatSessions } from "./useChatSessions";
import { ACTIVE_POLL_MS, IDLE_POLL_MS, useScheduledRuns } from "./useScheduledRuns";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps a newer research revision when an earlier workspace request returns last", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = "loupist-quality";
  const initial = await bridge.loupistSelect(owner);
  const old = { ...initial, research_revision: 1 };
  const fresh = { ...initial, research_revision: 2, threads: [...initial.threads, {
    ...initial.threads[0], id: "research-child", home: false, messages: [],
    research_handoff: { handoffId: "research-handoff", status: "created" as const, createdAtMs: 1 },
  }] };
  let resolveStale!: (snapshot: typeof old) => void;
  const stale = new Promise<typeof old>(resolve => { resolveStale = resolve; });
  vi.spyOn(bridge, "loupistSelect").mockReturnValueOnce(stale).mockResolvedValue(fresh);
  const { result } = renderHook(() => useChatSessions(bridge));
  const pending = result.current.readWorkspace(owner);
  expect(await result.current.readWorkspace(owner)).toEqual(fresh);
  resolveStale(old);
  expect(await pending).toEqual(fresh);
});

it("pauses polling while hidden, uses slow fallback when visible idle, and polls briskly during active runs or push events", async () => {
  vi.useFakeTimers();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const activity = vi.spyOn(bridge, "scheduledTasksActivity").mockResolvedValue([]);
  const listeners = new Set<(event: { loupistId: string }) => void>();
  vi.spyOn(bridge, "onInboxChanged").mockImplementation(handler => {
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  });
  const { unmount } = renderHook(() => {
    const chat = useChatSessions(bridge);
    useScheduledRuns(bridge, "loupist-quality", chat);
  });

  // Hidden on mount: zero polls even across 120s.
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(activity).not.toHaveBeenCalled();

  // Returning to visible polls immediately, then drops onto IDLE_POLL_MS when idle.
  visibility.mockReturnValue("visible");
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(activity).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_POLL_MS - 1); });
  expect(activity).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(activity).toHaveBeenCalledTimes(2);

  // Focus triggers an immediate poll and resets the idle timer.
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); fireEvent.focus(window); });
  expect(activity).toHaveBeenCalledTimes(3);

  // Active running task switches cadence to ACTIVE_POLL_MS.
  activity.mockResolvedValue([scheduledRunFixture({ status: "running" })]);
  await act(async () => { for (const listener of listeners) listener({ loupistId: "loupist-quality" }); });
  expect(activity).toHaveBeenCalledTimes(4);
  await act(async () => { await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS); });
  expect(activity).toHaveBeenCalledTimes(5);

  // Once the run completes, cadence relaxes back to IDLE_POLL_MS.
  activity.mockResolvedValue([scheduledRunFixture({ status: "succeeded" })]);
  await act(async () => { await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS); });
  expect(activity).toHaveBeenCalledTimes(6);
  await act(async () => { await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS * 2); });
  expect(activity).toHaveBeenCalledTimes(6);
  await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_POLL_MS - ACTIVE_POLL_MS * 2); });
  expect(activity).toHaveBeenCalledTimes(7);

  // Becoming hidden pauses again immediately; push events defer until visible.
  visibility.mockReturnValue("hidden");
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
    for (const listener of listeners) listener({ loupistId: "loupist-quality" });
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 2);
  });
  expect(activity).toHaveBeenCalledTimes(7);

  visibility.mockReturnValue("visible");
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(activity).toHaveBeenCalledTimes(8);
  unmount();
});

it("discovers a manual run that has already finished when Run now returns", async () => {
  vi.useFakeTimers();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const initial = await bridge.loupistSelect("loupist-quality");
  const activity = vi.spyOn(bridge, "scheduledTasksActivity").mockResolvedValue([]);
  const watch = vi.spyOn(bridge, "scheduledTaskWatch");
  const { result, unmount } = renderHook(() => {
    const chat = useChatSessions(bridge);
    useScheduledRuns(bridge, "loupist-quality", chat);
    return { chat };
  });
  act(() => result.current.chat.hydrateThreadsForLoupist("loupist-quality", initial.threads));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const thread = await bridge.chatCreate({ loupist_id: "loupist-quality", title: "Immediate manual result" });
  const completed = scheduledRunFixture({ thread_id: thread.id, status: "failed", finished_at_ms: 2000 });
  activity.mockResolvedValue([completed]);
  await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_POLL_MS); });
  expect(result.current.chat.threadsByLoupist["loupist-quality"].some((item) => item.id === thread.id)).toBe(true);
  expect(watch).not.toHaveBeenCalled();
  unmount();
});

it.each([true, false])("discovers completed runs without ever seeing them live (before first poll: %s)", async (beforeFirstPoll) => {
  vi.useFakeTimers();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const initial = await bridge.loupistSelect("loupist-quality");
  const resultThread = await bridge.chatCreate({ loupist_id: "loupist-quality", title: "Automatic result" });
  const completed = scheduledRunFixture({ thread_id: resultThread.id, status: "succeeded", finished_at_ms: 2000 });
  const activity = vi.spyOn(bridge, "scheduledTasksActivity").mockResolvedValue(beforeFirstPoll ? [completed] : []);
  const select = vi.spyOn(bridge, "loupistSelect");
  const watch = vi.spyOn(bridge, "scheduledTaskWatch");
  const { result, unmount } = renderHook(() => {
    const chat = useChatSessions(bridge);
    useScheduledRuns(bridge, "loupist-quality", chat);
    return chat;
  });
  act(() => result.current.hydrateThreadsForLoupist("loupist-quality", initial.threads));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  if (!beforeFirstPoll) {
    expect(result.current.threadsByLoupist["loupist-quality"].some((thread) => thread.id === resultThread.id)).toBe(false);
    activity.mockResolvedValue([completed]);
    await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_POLL_MS); });
  }
  expect(result.current.threadsByLoupist["loupist-quality"].some((thread) => thread.id === resultThread.id)).toBe(true);
  expect(watch).not.toHaveBeenCalled();
  const refreshes = select.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 2); });
  expect(select).toHaveBeenCalledTimes(refreshes);
  unmount();
});

it("retries failed completion refreshes and updates an already loaded Chat", async () => {
  vi.useFakeTimers();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const workspace = await bridge.loupistSelect("loupist-quality");
  const thread = workspace.threads[0];
  const fresh = { ...thread, messages: [...thread.messages, { id: "scheduled-answer", role: "assistant" as const, content: "Fresh scheduled answer", status: "complete" as const, created_at: new Date().toISOString() }] };
  const activity = vi.spyOn(bridge, "scheduledTasksActivity").mockResolvedValue([]);
  const select = vi.spyOn(bridge, "loupistSelect").mockRejectedValueOnce(new Error("temporary storage failure")).mockResolvedValue({ ...workspace, threads: [fresh, ...workspace.threads.slice(1)] });
  const { result, unmount } = renderHook(() => {
    const chat = useChatSessions(bridge);
    useScheduledRuns(bridge, "loupist-quality", chat);
    return chat;
  });
  act(() => result.current.hydrateThreadsForLoupist("loupist-quality", workspace.threads));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  activity.mockResolvedValue([scheduledRunFixture({ thread_id: thread.id, status: "succeeded", finished_at_ms: 2000 })]);
  await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_POLL_MS); });
  expect(select).toHaveBeenCalledTimes(1);
  expect(result.current.threadsByLoupist["loupist-quality"][0].messages).toEqual(thread.messages);
  await act(async () => { await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS); });
  expect(select).toHaveBeenCalledTimes(2);
  expect(result.current.threadsByLoupist["loupist-quality"][0].messages.at(-1)?.content).toBe("Fresh scheduled answer");
  unmount();
});

it("ignores a discovery response from the previous Loupist after switching", async () => {
  vi.useFakeTimers();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  let resolveOld!: (runs: ScheduledRun[]) => void;
  vi.spyOn(bridge, "scheduledTasksActivity").mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; })).mockResolvedValue([]);
  const select = vi.spyOn(bridge, "loupistSelect");
  const watch = vi.spyOn(bridge, "scheduledTaskWatch");
  const { rerender, unmount } = renderHook(({ loupistId }) => {
    const chat = useChatSessions(bridge);
    useScheduledRuns(bridge, loupistId, chat);
  }, { initialProps: { loupistId: "loupist-quality" } });
  rerender({ loupistId: "loupist-value" });
  await act(async () => { resolveOld([scheduledRunFixture()]); await vi.advanceTimersByTimeAsync(0); });
  expect(select).not.toHaveBeenCalled();
  expect(watch).not.toHaveBeenCalled();
  unmount();
});

it("does not let an earlier in-flight read clear a newer hidden inbox event", async () => {
  vi.useFakeTimers();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  let visibilityState: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);
  const initial = await bridge.loupistSelect("loupist-quality");
  const baseThread = initial.threads[0];
  const staleWorkspace = {
    ...initial,
    threads: [{ ...baseThread, title: "Stale before hidden inbox" }, ...initial.threads.slice(1)],
  };
  const freshWorkspace = {
    ...initial,
    threads: [{ ...baseThread, title: "Fresh after hidden inbox" }, ...initial.threads.slice(1)],
  };
  let resolveStale!: (value: typeof initial) => void;
  const stalePromise = new Promise<typeof initial>((resolve) => { resolveStale = resolve; });
  const select = vi.spyOn(bridge, "loupistSelect")
    .mockReturnValueOnce(stalePromise)
    .mockResolvedValue(freshWorkspace);
  vi.spyOn(bridge, "scheduledTasksActivity").mockResolvedValue([]);
  const listeners = new Set<(event: { loupistId: string }) => void>();
  vi.spyOn(bridge, "onInboxChanged").mockImplementation((handler) => {
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  });

  const { result, unmount } = renderHook(() => {
    const chat = useChatSessions(bridge);
    const runs = useScheduledRuns(bridge, "loupist-quality", chat);
    return { chat, runs };
  });

  // Let mount's initial visibility poll settle before starting an overlapping read.
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });

  // Start an in-flight read while visible.
  let pendingRead!: Promise<Set<string>>;
  act(() => {
    pendingRead = result.current.runs.refreshThreads("loupist-quality");
  });
  expect(select).toHaveBeenCalledTimes(1);

  // While the read is in flight, hide the window and emit a newer inbox event.
  visibilityState = "hidden";
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
    for (const listener of listeners) listener({ loupistId: "loupist-quality" });
    resolveStale(staleWorkspace);
    await pendingRead;
  });
  expect(select).toHaveBeenCalledTimes(1);
  expect(result.current.chat.threadsByLoupist["loupist-quality"]?.[0]?.title).toBe("Stale before hidden inbox");

  // Returning to visible must detect the un-synced inbox version and re-read even with no scheduled task delta.
  visibilityState = "visible";
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(select).toHaveBeenCalledTimes(2);
  expect(result.current.chat.threadsByLoupist["loupist-quality"]?.[0]?.title).toBe("Fresh after hidden inbox");
  unmount();
});

it("retains hidden inbox updates for other cached profiles and refreshes on visibility restore or profile switch", async () => {
  vi.useFakeTimers();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  let visibilityState: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);
  const valueInitial = await bridge.loupistSelect("loupist-value");
  const valueFirstUpdate = {
    ...valueInitial,
    threads: [{ ...valueInitial.threads[0], title: "Updated while hidden 1" }, ...valueInitial.threads.slice(1)],
  };
  const valueSecondUpdate = {
    ...valueInitial,
    threads: [{ ...valueInitial.threads[0], title: "Updated while hidden 2" }, ...valueInitial.threads.slice(1)],
  };
  vi.spyOn(bridge, "scheduledTasksActivity").mockResolvedValue([]);
  const select = vi.spyOn(bridge, "loupistSelect")
    .mockResolvedValueOnce(valueFirstUpdate)
    .mockResolvedValue(valueSecondUpdate);
  const listeners = new Set<(event: { loupistId: string }) => void>();
  vi.spyOn(bridge, "onInboxChanged").mockImplementation((handler) => {
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  });

  const { result, rerender, unmount } = renderHook(({ loupistId }) => {
    const chat = useChatSessions(bridge);
    useScheduledRuns(bridge, loupistId, chat);
    return chat;
  }, { initialProps: { loupistId: "loupist-quality" } });

  act(() => result.current.hydrateThreadsForLoupist("loupist-value", valueInitial.threads));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });

  // Hidden inbox change for another cached profile defers read until visible.
  visibilityState = "hidden";
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
    for (const listener of listeners) listener({ loupistId: "loupist-value" });
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
  });
  expect(select).not.toHaveBeenCalled();

  visibilityState = "visible";
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(select).toHaveBeenCalledTimes(1);
  expect(select).toHaveBeenLastCalledWith("loupist-value");
  expect(result.current.threadsByLoupist["loupist-value"]?.[0]?.title).toBe("Updated while hidden 1");

  // Switching directly to that profile after another hidden event refreshes it on entry.
  visibilityState = "hidden";
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
    for (const listener of listeners) listener({ loupistId: "loupist-value" });
  });
  expect(select).toHaveBeenCalledTimes(1);

  visibilityState = "visible";
  rerender({ loupistId: "loupist-value" });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(select).toHaveBeenCalledTimes(2);
  expect(result.current.threadsByLoupist["loupist-value"]?.[0]?.title).toBe("Updated while hidden 2");
  unmount();
});
