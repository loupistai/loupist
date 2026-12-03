import { act, renderHook } from "@testing-library/react";
import { currentVisit, lastSeenAt, markActive, recordVisit, useCurrentVisit, useLoupistVisit } from "./loupistVisit";

const MINUTE = 60_000;
const START = new Date(2026, 9, 31, 9, 0).getTime();

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START); localStorage.clear(); });
afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

const later = (minutes: number) => act(() => { vi.setSystemTime(Date.now() + minutes * MINUTE); });

describe("Loupist visits", () => {
  it("redraws a zero visit ID and preserves all 53 safe integer bits", () => {
    const draw = vi.spyOn(crypto, "getRandomValues")
      .mockImplementationOnce(buffer => { (buffer as BigUint64Array)[0] = 1n << 53n; return buffer; })
      .mockImplementationOnce(buffer => { (buffer as BigUint64Array)[0] = (1n << 64n) - 1n; return buffer; });
    try {
      const view = renderHook(() => useLoupistVisit("desk", true));
      expect(currentVisit("desk")?.id).toBe(Number.MAX_SAFE_INTEGER);
      expect(draw).toHaveBeenCalledTimes(2);
      view.unmount();
    } finally {
      draw.mockRestore();
    }
  });

  it("counts only visits of at least five minutes", () => {
    expect(recordVisit("loupist-a", START, START + 4 * MINUTE)).toBe(false);
    expect(lastSeenAt("loupist-a")).toBeUndefined();
    expect(recordVisit("loupist-a", START, START + 5 * MINUTE)).toBe(true);
    expect(lastSeenAt("loupist-a")).toBe(START + 5 * MINUTE);
    expect(lastSeenAt("loupist-b")).toBeUndefined();
  });

  it("treats unreadable storage as a first visit", () => {
    localStorage.setItem("loupist.loupistVisit.v1", "{not json");
    expect(lastSeenAt("loupist-a")).toBeUndefined();
    localStorage.setItem("loupist.loupistVisit.v1", JSON.stringify({ "loupist-a": { lastSeenAtMs: "yesterday" } }));
    expect(lastSeenAt("loupist-a")).toBeUndefined();
  });

  it("records the visit when the user leaves the Loupist, never after a quick look", () => {
    const view = renderHook(({ loupistId, present }) => useLoupistVisit(loupistId, present), { initialProps: { loupistId: "loupist-a" as string | null, present: true } });
    later(2);
    view.rerender({ loupistId: "loupist-b", present: true });
    expect(lastSeenAt("loupist-a")).toBeUndefined();
    later(6);
    view.rerender({ loupistId: "loupist-b", present: false });
    expect(lastSeenAt("loupist-b")).toBe(START + 8 * MINUTE);
    view.unmount();
  });

  it("ends the visit when the window is away for more than five minutes", () => {
    const view = renderHook(() => useLoupistVisit("loupist-a", true));
    later(6);
    const leftAt = Date.now();
    act(() => { window.dispatchEvent(new Event("blur")); });
    later(3);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(lastSeenAt("loupist-a")).toBeUndefined();
    act(() => { window.dispatchEvent(new Event("blur")); });
    later(6);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(lastSeenAt("loupist-a")).toBe(leftAt + 3 * MINUTE);
    later(1);
    view.unmount();
    expect(lastSeenAt("loupist-a")).toBe(leftAt + 3 * MINUTE);
  });

  it("keeps the visit in progress per Loupist, starting each one inactive", () => {
    const view = renderHook(({ loupistId }) => useLoupistVisit(loupistId, true), { initialProps: { loupistId: "loupist-a" } });
    const watched = renderHook(() => useCurrentVisit("loupist-a"));
    expect(watched.result.current).toMatchObject({ openedAtMs: START, active: false });
    later(6);
    markActive("loupist-b");
    expect(currentVisit("loupist-b")).toBeUndefined();
    expect(watched.result.current?.active).toBe(false);
    act(() => markActive("loupist-a"));
    expect(watched.result.current).toMatchObject({ openedAtMs: START, active: true });
    // Marking a visit active is not the end of a visit: the last counted visit stays as it was.
    expect(lastSeenAt("loupist-a")).toBeUndefined();
    // Another Loupist: the first visit ends and is counted, the new one starts inactive.
    view.rerender({ loupistId: "loupist-b" });
    expect(watched.result.current).toBeUndefined();
    expect(lastSeenAt("loupist-a")).toBe(START + 6 * MINUTE);
    expect(currentVisit("loupist-b")).toMatchObject({ openedAtMs: START + 6 * MINUTE, active: false });
    view.unmount();
    expect(currentVisit("loupist-b")).toBeUndefined();
  });

  it("starts the visit after a long absence inactive again", () => {
    const view = renderHook(() => useLoupistVisit("loupist-a", true));
    act(() => markActive("loupist-a"));
    later(6);
    act(() => { window.dispatchEvent(new Event("blur")); });
    later(6);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(currentVisit("loupist-a")).toMatchObject({ openedAtMs: START + 12 * MINUTE, active: false });
    expect(lastSeenAt("loupist-a")).toBe(START + 6 * MINUTE);
    view.unmount();
  });
});

it("keeps simultaneous window visits distinct and closes only the originating visit", async () => {
  const close = vi.fn(async () => {});
  const bridge = { scheduledProposalVisitStart: vi.fn(async () => {}), scheduledProposalVisitEnd: close };
  const north = renderHook(() => useLoupistVisit("desk", true, bridge));
  const first = currentVisit("desk")!;
  const south = renderHook(() => useLoupistVisit("desk", true, bridge));
  const second = currentVisit("desk")!;
  expect(first.openedAtMs).toBe(second.openedAtMs);
  expect(first.id).not.toBe(second.id);
  expect(close).not.toHaveBeenCalled();
  await act(async () => { north.unmount(); });
  expect(close).toHaveBeenCalledExactlyOnceWith({ loupist_id: "desk", visit: first.id });
  expect(currentVisit("desk")?.id).toBe(second.id);
  await act(async () => { south.unmount(); });
  expect(close).toHaveBeenLastCalledWith({ loupist_id: "desk", visit: second.id });
});

it("closes a hidden page once and gives a restored window a fresh visit", async () => {
  const close = vi.fn(async () => {});
  const bridge = { scheduledProposalVisitStart: vi.fn(async () => {}), scheduledProposalVisitEnd: close };
  const windowVisit = renderHook(() => useLoupistVisit("desk", true, bridge));
  const first = currentVisit("desk")!.id;
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  expect(close).toHaveBeenCalledExactlyOnceWith({ loupist_id: "desk", visit: first });
  act(() => { window.dispatchEvent(new Event("pageshow")); });
  const second = currentVisit("desk")!.id;
  expect(second).not.toBe(first);
  await act(async () => { windowVisit.unmount(); });
  expect(close.mock.calls).toEqual([[{ loupist_id: "desk", visit: first }], [{ loupist_id: "desk", visit: second }]]);
});
