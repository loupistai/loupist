import { act, renderHook, waitFor } from "@testing-library/react";
import { MockLoupistBridge } from "../bridge/mockBridge";
import { MOCK_LOUPISTS } from "../bridge/mock/fixtures";
import { dismissAttentionItem, undoProposalDecline } from "./attentionActions";
import { currentVisit, useLoupistVisit } from "./loupistVisit";
import { endProposalVisit, setProposalDecline, startProposalVisit } from "./proposalDecline";
import { useAttentionState } from "./useAttention";

it("cancels a queued decline and Undo when the host has not received either write", async () => {
  const bridge = {};
  const decline = vi.fn(async () => {});
  const undo = vi.fn(async () => {});
  const current = () => true;
  const pending = setProposalDecline(bridge, "owner", "task", 100, { declined: true, current, write: decline });
  const restored = setProposalDecline(bridge, "owner", "task", 100, { declined: false, current, write: undo });
  await Promise.all([pending, restored]);
  expect(decline).not.toHaveBeenCalled();
  expect(undo).not.toHaveBeenCalled();
});

it("honors an accepted Undo when the earlier decline is rejected by the host", async () => {
  const bridge = {};
  let reject!: (error: Error) => void;
  const gate = new Promise<void>((_resolve, rejectWrite) => { reject = rejectWrite; });
  const decline = vi.fn(() => gate);
  const undo = vi.fn(async () => {});
  const current = () => true;
  const pending = setProposalDecline(bridge, "owner", "task", 100, { declined: true, current, write: decline });
  await vi.waitFor(() => expect(decline).toHaveBeenCalledOnce());
  const restored = setProposalDecline(bridge, "owner", "task", 100, { declined: false, current, write: undo });
  reject(new Error("The proposal changed"));
  await expect(Promise.all([pending, restored])).resolves.toEqual([undefined, undefined]);
  expect(undo).not.toHaveBeenCalled();
});

it("registers the window's visit before its first decision and finishes that decision before closure", async () => {
  const calls: string[] = [];
  let ready!: () => void;
  const bridge = {
    scheduledProposalVisitStart: () => new Promise<void>(resolve => { calls.push("opening"); ready = resolve; }),
    scheduledProposalVisitEnd: async () => { calls.push("closed"); },
  };
  startProposalVisit(bridge, "desk", 101);
  const write = setProposalDecline(bridge, "desk", "task", 101, {
    declined: true, current: () => true, write: async () => { calls.push("declined"); },
  });
  const end = endProposalVisit(bridge, "desk", 101);
  await Promise.resolve();
  expect(calls).toEqual(["opening"]);
  ready();
  await Promise.all([write, end]);
  expect(calls).toEqual(["opening", "declined", "closed"]);
});

it("keeps a declined proposal undoable in its window while another visits and leaves the same owner", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = MOCK_LOUPISTS[0]!.id;
  const task = await bridge.proposeScheduledTask({
    loupist_id: owner, title: "Inventory", prompt: "Compare inventories",
    schedule: { kind: "weekly", days: [1], hour: 9, minute: 0, timezone: "UTC" },
    target: { kind: "new_chat" }, model_profile_id: "", thinking_level: "", run_options: {},
    use_memory: false, update_memory: false, status: "paused",
  });
  const first = renderHook(() => useLoupistVisit(owner, true, bridge));
  const visit = currentVisit(owner)!.id;
  const view = renderHook(() => useAttentionState(bridge));
  await waitFor(() => expect(view.result.current.items.some(item => item.recordId === task.id)).toBe(true));
  const item = view.result.current.items.find(item => item.recordId === task.id)!;
  await act(() => dismissAttentionItem(bridge, item));
  expect(view.result.current.snapshot!.tasks.find(row => row.id === task.id)?.declined_in_visit).toBe(visit);

  // Each webview has its own visit module, but they send commands to one host.
  vi.resetModules();
  const otherWindow = await import("./loupistVisit");
  const close = vi.spyOn(bridge, "scheduledProposalVisitEnd");
  const second = renderHook(() => otherWindow.useLoupistVisit(owner, true, bridge));
  const otherVisit = otherWindow.currentVisit(owner)!.id;
  expect(otherVisit).not.toBe(visit);
  expect(close).not.toHaveBeenCalled();
  await act(async () => { second.unmount(); });
  expect(close).toHaveBeenCalledExactlyOnceWith({ loupist_id: owner, visit: otherVisit });
  expect(view.result.current.snapshot!.resolved).toContainEqual(expect.objectContaining({ item, disposition: "declinedThisVisit" }));
  await act(() => undoProposalDecline(bridge, item, visit));
  expect(view.result.current.items.map(item => item.recordId)).toContain(task.id);
  expect(view.result.current.snapshot!.tasks.find(row => row.id === task.id)?.declined_in_visit).toBeUndefined();
  first.unmount();
});
