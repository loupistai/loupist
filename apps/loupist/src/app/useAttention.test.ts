import { act, renderHook } from "@testing-library/react";
import { MockLoupistBridge } from "../bridge/mockBridge";
import { MOCK_LOUPISTS } from "../bridge/mock/fixtures";
import { chatSessionKey } from "../chat/sessionRegistry";
import { attentionKey, refreshAttention, submitAttention, useAttentionState, useFinishedWhileHidden } from "./useAttention";
import { EMPTY_CHAT_THREAD_ID } from "./emptyChat";

const loupist = MOCK_LOUPISTS[0]!;
const key = chatSessionKey(loupist.id, "chat-a");
const other = chatSessionKey(loupist.id, "chat-b");

it("marks a run that ended out of sight, notifies once, and clears when the chat is opened", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const { result, rerender } = renderHook((props: { running: ReadonlySet<string>; visible: string | null }) =>
    useFinishedWhileHidden({ bridge, loupists: [loupist], runningThreadKeys: props.running, visibleChatKey: props.visible }),
  { initialProps: { running: new Set([key, other]), visible: other } });
  // chat-a ends while the user reads chat-b; chat-b ends in view.
  rerender({ running: new Set(), visible: other });
  expect([...result.current.finishedKeys]).toEqual([key]);
  expect(bridge.notifications).toEqual([{ loupistId: loupist.id, chatId: "chat-a", title: `${loupist.name} finished` }]);
  act(() => rerender({ running: new Set(), visible: key }));
  expect(result.current.finishedKeys.size).toBe(0);
});

it("does not treat a new chat's move from its draft id as an ending", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const draft = chatSessionKey(loupist.id, EMPTY_CHAT_THREAD_ID);
  const { result, rerender } = renderHook((props: { running: ReadonlySet<string> }) =>
    useFinishedWhileHidden({ bridge, loupists: [loupist], runningThreadKeys: props.running, visibleChatKey: key }),
  { initialProps: { running: new Set([draft]) } });
  rerender({ running: new Set([key]) });
  expect(result.current.finishedKeys.size).toBe(0);
  expect(bridge.notifications).toEqual([]);
});

it("counts a visible but unfocused window as watching its chat, and a hidden one as away", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const { result, rerender } = renderHook((props: { running: ReadonlySet<string> }) =>
    useFinishedWhileHidden({ bridge, loupists: [loupist], runningThreadKeys: props.running, visibleChatKey: key }),
  { initialProps: { running: new Set([key]) } });
  // Another app is in front; the chat stays on screen and its reply finishes.
  rerender({ running: new Set() });
  expect(result.current.finishedKeys.size).toBe(0);
  expect(bridge.notifications).toEqual([]);
  // The window is hidden when the next reply finishes.
  visibility.mockReturnValue("hidden");
  rerender({ running: new Set([key]) });
  rerender({ running: new Set() });
  expect([...result.current.finishedKeys]).toEqual([key]);
  expect(bridge.notifications).toHaveLength(1);
  // Shown again, though still unfocused: the chat is on screen, so the dot clears.
  visibility.mockReturnValue("visible");
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(result.current.finishedKeys.size).toBe(0);
  visibility.mockRestore();
});

type Snapshot = Awaited<ReturnType<MockLoupistBridge["attentionList"]>>;
const waiting = {
  kind: "question" as const, recordId: "q1", scope: { loupist: "desk" }, loupistId: "desk", loupistName: "Desk", title: "Which period?", atMs: 12,
};
const snapshot = (epoch: string, revision: number, items: Snapshot["items"] = []): Snapshot => ({
  epoch, revision, items, unavailableScopes: [], tasks: [], resolved: [], handoffs: {},
});
function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const done = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { resolve, reject, done };
}

function controlled() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  let send!: (next: Snapshot) => void;
  let ready!: () => void;
  const subscribe = vi.spyOn(bridge, "onAttentionChanged").mockImplementation((handler, attached) => {
    send = handler;
    ready = attached;
    return () => {};
  });
  let host = snapshot("host", 1, [waiting]);
  const list = vi.spyOn(bridge, "attentionList").mockImplementation(async () => host);
  return { bridge, list, subscribe, send: (next: Snapshot) => send(next), ready: () => ready(), setHost: (next: Snapshot) => { host = next; } };
}

it("attaches one listener for all readers, replays a newer snapshot across bootstrap and skips stale events", async () => {
  const transport = controlled();
  const initial = gate<Snapshot>();
  transport.list.mockImplementationOnce(() => initial.done);
  const first = renderHook(() => useAttentionState(transport.bridge));
  const second = renderHook(() => useAttentionState(transport.bridge));
  expect(transport.subscribe).toHaveBeenCalledOnce();
  expect(transport.list).not.toHaveBeenCalled();
  const newest = snapshot("host", 3, [waiting]);
  await act(async () => {
    transport.send(newest);
    transport.ready();
    await Promise.resolve();
    expect(transport.list).toHaveBeenCalledOnce();
    initial.resolve(snapshot("host", 1));
  });
  expect(first.result.current.snapshot).toEqual(newest);
  expect(first.result.current).toBe(second.result.current);
  expect(Object.isFrozen(first.result.current.items)).toBe(true);
  act(() => { transport.send(snapshot("host", 3)); transport.send(snapshot("host", 2)); });
  expect(first.result.current.snapshot).toEqual(newest);
  act(() => transport.send(snapshot("host", 8)));
  expect(second.result.current.snapshot?.revision).toBe(8);
});

it("confirms a reboot epoch from the host and fences a delayed read across an online refresh", async () => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const late = transport.subscribe.mock.calls[0]![0];
  const rebooted = snapshot("second", 1);
  transport.setHost(rebooted);
  await act(async () => { transport.send(rebooted); });
  expect(inspector.result.current.snapshot).toEqual(rebooted);
  act(() => late(snapshot("host", 100, [waiting])));
  expect(inspector.result.current.snapshot).toEqual(rebooted);

  const pending = gate<Snapshot>();
  transport.list.mockImplementationOnce(() => pending.done);
  let beforeResume: Promise<void>;
  await act(async () => { beforeResume = refreshAttention(transport.bridge); });
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    pending.resolve(snapshot("third", 90));
    await beforeResume;
  });
  expect(transport.subscribe).toHaveBeenCalledOnce();
  expect(inspector.result.current.snapshot).toEqual(rebooted);
});

it("samples changes missed while the provider listener attaches and detaches after the last reader", async () => {
  const transport = controlled();
  const stop = vi.fn();
  let attached!: () => void;
  const subscribe = vi.spyOn(transport.bridge, "onProviderStatus").mockImplementation((_handler, ready) => {
    attached = ready!;
    return stop;
  });
  const first = renderHook(() => useAttentionState(transport.bridge));
  const second = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  transport.setHost(snapshot("host", 2));
  await act(async () => attached());
  expect(second.result.current.snapshot?.revision).toBe(2);
  expect(subscribe).toHaveBeenCalledOnce();
  first.unmount();
  expect(stop).not.toHaveBeenCalled();
  second.unmount();
  expect(stop).toHaveBeenCalledOnce();
});

it.each(["resolves", "rejects"])("coalesces provider changes during a read that %s and keeps newer attention revisions", async outcome => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const pending = gate<Snapshot>();
  const latest = gate<Snapshot>();
  transport.list.mockImplementationOnce(() => pending.done).mockImplementationOnce(() => latest.done);
  await act(async () => transport.bridge.setProviderStatus("openai", { state: "needs_reconnect" }));
  expect(transport.list).toHaveBeenCalledTimes(2);
  await act(async () => {
    transport.bridge.setProviderStatus("openai", { state: "connected" });
    transport.bridge.setProviderStatus("anthropic", { state: "connected" });
    if (outcome === "resolves") pending.resolve(snapshot("host", 2));
    else pending.reject(new Error("superseded read failed"));
  });
  expect(transport.list).toHaveBeenCalledTimes(3);
  expect(inspector.result.current.snapshot?.revision).toBe(1);
  expect(inspector.result.current.error).toBeNull();
  await act(async () => {
    transport.send(snapshot("host", 4));
    latest.resolve(snapshot("host", 3));
  });
  expect(inspector.result.current.snapshot?.revision).toBe(4);
  inspector.unmount();
  transport.bridge.setProviderStatus("openai", { state: "needs_reconnect" });
  await Promise.resolve();
  expect(transport.list).toHaveBeenCalledTimes(3);
});

it.each(["focus", "visibilitychange"])("%s refreshes the live listener and admits an immediate decision", async event => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const row = inspector.result.current.items[0]!;
  const write = vi.fn(async () => snapshot("host", 2));
  await act(async () => {
    const target = event === "visibilitychange" ? document : window;
    target.dispatchEvent(new Event(event));
    await submitAttention(transport.bridge, row, write);
  });
  expect(transport.subscribe).toHaveBeenCalledOnce();
  expect(transport.list).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledExactlyOnceWith({ snapshot_epoch: "host", snapshot_revision: 1 });
  expect(inspector.result.current.items).toEqual([]);
});

it("keeps a decision pending across focus until the post-write refresh settles the row", async () => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const row = inspector.result.current.items[0]!;
  const write = gate<void>();
  const focusRead = gate<Snapshot>();
  const afterWrite = gate<Snapshot>();
  transport.list.mockImplementationOnce(() => focusRead.done).mockImplementationOnce(() => afterWrite.done);
  let command!: Promise<void>;
  act(() => { command = submitAttention(transport.bridge, row, () => write.done); });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { write.resolve(); });
  await act(async () => { focusRead.resolve(snapshot("host", 1, [waiting])); });
  expect(inspector.result.current.items).toEqual([row]);
  expect(inspector.result.current.submitting.has(attentionKey(row))).toBe(true);
  expect(transport.list).toHaveBeenCalledTimes(3);
  await act(async () => { afterWrite.resolve(snapshot("host", 2)); await command; });
  expect(inspector.result.current.items).toEqual([]);
  expect(inspector.result.current.submitting.size).toBe(0);
});

it.each(["command", "event"] as const)("commits one immutable revision whichever arrives first (%s)", async first => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const item = inspector.result.current.items[0]!;
  const reply = gate<Snapshot>();
  const write = vi.fn(() => reply.done);
  let done!: Promise<Snapshot>;
  act(() => { done = submitAttention(transport.bridge, item, write); });
  expect(inspector.result.current.submitting.has(attentionKey(item))).toBe(true);
  expect(inspector.result.current.items).toEqual([item]);
  const committed = snapshot("host", 2);
  if (first === "event") act(() => transport.send(committed));
  await act(async () => { reply.resolve(committed); await done; });
  const after = inspector.result.current.snapshot;
  act(() => transport.send(snapshot("host", 2, [item])));
  expect(inspector.result.current.snapshot).toBe(after);
  expect(inspector.result.current.items).toEqual([]);
  expect(inspector.result.current.submitting.size).toBe(0);
  expect(write).toHaveBeenCalledExactlyOnceWith({ snapshot_epoch: "host", snapshot_revision: 1 });
});

it("retains the last projection through read errors and refuses a partial owner's writes", async () => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const previous = inspector.result.current.snapshot;
  transport.list.mockRejectedValueOnce(new Error("Unavailable"));
  await act(async () => refreshAttention(transport.bridge));
  expect(inspector.result.current.snapshot).toBe(previous);
  expect(inspector.result.current.error).toBeInstanceOf(Error);
  const partial = { ...snapshot("host", 2, [waiting]), unavailableScopes: [{ loupist: "desk" }] };
  transport.setHost(partial);
  act(() => transport.send(partial));
  const write = vi.fn();
  await act(async () => { await expect(submitAttention(transport.bridge, inspector.result.current.items[0]!, write)).rejects.toThrow(); });
  expect(write).not.toHaveBeenCalled();
  expect(inspector.result.current.items).toEqual([waiting]);
});

it("migrates matching observations through the host while leaving actionable requests alive", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const observed = { ...waiting, kind: "lineCrossed" as const, recordId: "asset", atMs: 14 };
  const offered = { ...waiting, kind: "offer" as const, recordId: "offer" };
  bridge.attentionItems = [observed, offered];
  localStorage.setItem("loupist.attention.dismissed.v1", JSON.stringify({ "lineCrossed:desk:asset": 14, "offer:desk:offer": 999 }));
  const dismiss = vi.spyOn(bridge, "attentionItemDismiss");
  try {
    const inspector = renderHook(() => useAttentionState(bridge));
    await vi.waitFor(() => expect(inspector.result.current.items.map(i => i.recordId)).toEqual(["offer"]));
    expect(dismiss).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledWith(expect.objectContaining({ kind: "lineCrossed", record_id: "asset", occurrence_at_ms: 14 }));
  } finally { localStorage.removeItem("loupist.attention.dismissed.v1"); }
});

it("releases lost submissions after a reboot and keeps an old reply out of the new host", async () => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const before = gate<Snapshot>();
  const after = gate<Snapshot>();
  let oldCommand!: Promise<Snapshot>;
  act(() => { oldCommand = submitAttention(transport.bridge, inspector.result.current.items[0]!, () => before.done); });
  const reboot = snapshot("new", 1, [{ ...waiting }]);
  transport.setHost(reboot);
  await act(async () => { transport.send(reboot); });
  expect(inspector.result.current.submitting.size).toBe(0);
  let newCommand!: Promise<Snapshot>;
  act(() => { newCommand = submitAttention(transport.bridge, inspector.result.current.items[0]!, () => after.done); });
  await act(async () => { before.resolve(snapshot("host", 14)); await expect(oldCommand).rejects.toThrow(); });
  expect(inspector.result.current.snapshot).toEqual(reboot);
  expect(inspector.result.current.submitting.size).toBe(1);
  await act(async () => { after.resolve(snapshot("new", 2)); await newCommand; });
  expect(inspector.result.current.items).toEqual([]);
});

it("recovers a missed expiry at its own deadline without a render or focus change", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    const transport = controlled();
    transport.setHost(snapshot("host", 1, [{ ...waiting, expiresAtMs: Date.now() + 10_000 }]));
    const inspector = renderHook(() => useAttentionState(transport.bridge));
    await act(async () => transport.ready());
    expect(inspector.result.current.items).toHaveLength(1);
    transport.setHost(snapshot("host", 2));
    await act(async () => vi.advanceTimersByTimeAsync(10_001));
    expect(inspector.result.current.items).toEqual([]);
    expect(transport.list).toHaveBeenCalledTimes(2);
    inspector.unmount();
  } finally { vi.useRealTimers(); }
});

it("coalesces repeated refreshes and rejects a command captured on a superseded occurrence", async () => {
  const transport = controlled();
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const old = inspector.result.current.items[0]!;
  const recent = { ...old, atMs: old.atMs + 1 };
  transport.setHost(snapshot("host", 2, [recent]));
  await act(async () => { await Promise.all(Array.from({ length: 5 }, () => refreshAttention(transport.bridge))); });
  expect(transport.list).toHaveBeenCalledTimes(2);
  const write = vi.fn();
  await act(async () => { await expect(submitAttention(transport.bridge, old, write)).rejects.toThrow(); });
  expect(write).not.toHaveBeenCalled();
  expect(inspector.result.current.items).toEqual([recent]);
});

it("isolates different bridge hosts even when owners and request ids match", async () => {
  const first = controlled();
  const second = controlled();
  const inspector = renderHook(({ bridge }: { bridge: MockLoupistBridge }) => useAttentionState(bridge),
    { initialProps: { bridge: first.bridge } });
  await act(async () => first.ready());
  const delayed = first.subscribe.mock.calls[0]![0];
  inspector.rerender({ bridge: second.bridge });
  expect(inspector.result.current.snapshot).toBeNull();
  const secondOwner = { ...waiting, title: "Which currency?" };
  second.setHost(snapshot("second-host", 1, [secondOwner]));
  await act(async () => second.ready());
  act(() => delayed(snapshot("host", 99, [waiting])));
  expect(inspector.result.current.items).toEqual([secondOwner]);
  expect(inspector.result.current.snapshot?.epoch).toBe("second-host");
});

it("disables equivalent permission reviews while a grant is submitted, keeping a live request distinct", async () => {
  const transport = controlled();
  const review = { ...waiting, kind: "approval" as const, toolName: "read_quote", connectionId: "custom", recordId: "refusal-a" };
  const other = { ...review, recordId: "refusal-b", chatId: "other" };
  const live = { ...review, kind: "interactiveApproval" as const, recordId: "live" };
  transport.setHost(snapshot("host", 1, [review, other, live]));
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const reply = gate<Snapshot>();
  let command!: Promise<Snapshot>;
  act(() => { command = submitAttention(transport.bridge, inspector.result.current.items[0]!, () => reply.done); });
  expect(inspector.result.current.submitting).toEqual(new Set([attentionKey(review), attentionKey(other)]));
  await act(async () => { reply.resolve(snapshot("host", 2, [live])); await command; });
  expect(inspector.result.current.items).toEqual([live]);
  expect(inspector.result.current.submitting.size).toBe(0);
});

it("keeps a different window's host-reserved approval disabled across local command completion", async () => {
  const transport = controlled();
  const reserved = { ...waiting, kind: "interactiveApproval" as const, recordId: "other-window", submitting: true };
  transport.setHost(snapshot("host", 2, [waiting, reserved]));
  const inspector = renderHook(() => useAttentionState(transport.bridge));
  await act(async () => transport.ready());
  const forbidden = vi.fn();
  await act(async () => {
    await expect(submitAttention(transport.bridge, inspector.result.current.items[1]!, forbidden)).rejects.toThrow();
  });
  expect(forbidden).not.toHaveBeenCalled();
  await act(async () => {
    await submitAttention(transport.bridge, inspector.result.current.items[0]!, async () => snapshot("host", 3, [reserved]));
  });
  expect(inspector.result.current.submitting).toEqual(new Set([attentionKey(reserved)]));
  act(() => transport.send(snapshot("host", 4, [{ ...reserved, submitting: false }])));
  expect(inspector.result.current.submitting.size).toBe(0);
});
