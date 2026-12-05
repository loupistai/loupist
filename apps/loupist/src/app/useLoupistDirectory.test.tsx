import { act, renderHook, waitFor } from "@testing-library/react";
import { MockLoupistBridge } from "../bridge/mockBridge";
import { useChatSessions } from "./useChatSessions";
import { useLoupistDirectory } from "./useLoupistDirectory";

const noopAsync = async () => {};
const noop = () => {};

function renderDirectory(bridge: MockLoupistBridge, closeWorkspace = noop) {
  return renderHook(() => {
    const chat = useChatSessions(bridge);
    return useLoupistDirectory(bridge, {
      chat,
      removeLoupistSessions: noopAsync,
      closeWorkspace,
      onSelectionStarted: noop,
    });
  });
}

describe("useLoupistDirectory", () => {
  it("finishes loading an empty directory without reading live runs", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "loupistList").mockResolvedValue([]);
    const activity = vi.spyOn(bridge, "runActivityList");
    const { result } = renderDirectory(bridge);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(activity).not.toHaveBeenCalled();
    expect(result.current.selectedLoupist).toBeNull();
  });

  it("reads only the latest selection once the save listener is ready", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const [, next] = await bridge.loupistList();
    const select = vi.spyOn(bridge, "loupistSelect");
    const listen = bridge.onChatSaveChanged.bind(bridge);
    let ready!: () => void;
    vi.spyOn(bridge, "onChatSaveChanged").mockImplementation((handler, onListening) => {
      ready = () => onListening?.();
      return listen(handler);
    });
    const { result } = renderDirectory(bridge);

    await waitFor(() => expect(result.current.desiredLoupistIdRef.current).toBe(result.current.loupists[0]?.id));
    expect(select).not.toHaveBeenCalled();
    await act(async () => {
      const switching = result.current.selectLoupist(next!.id);
      ready();
      expect(await switching).toBe(true);
    });

    expect(select.mock.calls).toEqual([[next!.id]]);
    expect(result.current.selectedLoupist?.id).toBe(next!.id);
    expect(result.current.loading).toBe(false);
  });

  it("adds and selects a created Loupist without calling loupistList again", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const list = vi.spyOn(bridge, "loupistList");
    const select = vi.spyOn(bridge, "loupistSelect");
    const { result } = renderDirectory(bridge);

    await waitFor(() => expect(result.current.loading).toBe(false));
    const initialCount = result.current.loupists.length;
    expect(list).toHaveBeenCalledTimes(1);

    let createdId: string | null = null;
    await act(async () => {
      createdId = await result.current.addLoupist({ name: "Rates desk", focus: "Central banks" });
    });

    expect(createdId).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(1);
    expect(result.current.loupists).toHaveLength(initialCount + 1);
    expect(result.current.loupists.at(-1)).toMatchObject({ id: createdId, name: "Rates desk" });
    expect(select).toHaveBeenLastCalledWith(createdId);
    expect(result.current.selectedLoupist?.id).toBe(createdId);
    expect(result.current.mutationError).toBeNull();
  });

  it("reports a create failure without calling loupistList again", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const list = vi.spyOn(bridge, "loupistList");
    vi.spyOn(bridge, "loupistCreate").mockRejectedValueOnce(new Error("Disk full"));
    const { result } = renderDirectory(bridge);

    await waitFor(() => expect(result.current.loading).toBe(false));
    const initialIds = result.current.loupists.map((item) => item.id);
    expect(list).toHaveBeenCalledTimes(1);

    let createdId: string | null = "unexpected";
    await act(async () => {
      createdId = await result.current.addLoupist({ name: "Rates desk" });
    });

    expect(createdId).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
    expect(result.current.loupists.map((item) => item.id)).toEqual(initialIds);
    expect(result.current.mutationError).toBe("Disk full");
    expect(result.current.loading).toBe(false);
  });

  it("ignores concurrent addLoupist calls while a creation is already in flight", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const originalCreate = bridge.loupistCreate.bind(bridge);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const create = vi.spyOn(bridge, "loupistCreate").mockImplementation(async (request) => {
      await gate;
      return originalCreate(request);
    });
    const { result } = renderDirectory(bridge);

    await waitFor(() => expect(result.current.loading).toBe(false));

    let firstPromise!: Promise<string | null>;
    let secondResult: string | null = "unexpected";
    await act(async () => {
      firstPromise = result.current.addLoupist({ name: "Rates desk" });
      secondResult = await result.current.addLoupist({ name: "Duplicate desk" });
    });

    expect(secondResult).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);

    let firstId: string | null = null;
    await act(async () => {
      release();
      firstId = await firstPromise;
    });

    expect(firstId).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
    expect(result.current.loupists.map((item) => item.name)).toContain("Rates desk");
    expect(result.current.loupists.map((item) => item.name)).not.toContain("Duplicate desk");
  });

  it("keeps a Loupist selected mid-delete and preserves concurrent list updates", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const originalDelete = bridge.loupistDelete.bind(bridge);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    vi.spyOn(bridge, "loupistDelete").mockImplementation(async (request) => {
      await deleteGate;
      return originalDelete(request);
    });
    const { result } = renderDirectory(bridge);

    await waitFor(() => expect(result.current.loading).toBe(false));
    const [first, second] = result.current.loupists;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(result.current.selectedLoupist?.id).toBe(first!.id);

    const freshThird = await bridge.loupistCreate({ name: "Macro desk" });

    let deletePromise!: Promise<void>;
    await act(async () => {
      deletePromise = result.current.deleteLoupist();
      await result.current.adoptLoupist(freshThird);
    });
    expect(result.current.selectedLoupist?.id).toBe(freshThird.id);

    await act(async () => {
      releaseDelete();
      await deletePromise;
    });

    expect(result.current.selectedLoupist?.id).toBe(freshThird.id);
    expect(result.current.loupists.map((item) => item.id)).not.toContain(first!.id);
    expect(result.current.loupists.map((item) => item.id)).toContain(second!.id);
    expect(result.current.loupists.map((item) => item.id)).toContain(freshThird.id);
  });

  it("clears a deleted committed selection even when a mid-delete switch to another Loupist fails", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const closeWorkspace = vi.fn();
    const originalDelete = bridge.loupistDelete.bind(bridge);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    vi.spyOn(bridge, "loupistDelete").mockImplementation(async (request) => {
      await deleteGate;
      return originalDelete(request);
    });
    const { result } = renderDirectory(bridge, closeWorkspace);

    await waitFor(() => expect(result.current.loading).toBe(false));
    const [first, second] = result.current.loupists;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(result.current.selectedLoupist?.id).toBe(first!.id);

    vi.spyOn(bridge, "loupistSelect").mockRejectedValueOnce(new Error("Folder missing"));
    closeWorkspace.mockClear();

    let deletePromise!: Promise<void>;
    await act(async () => {
      deletePromise = result.current.deleteLoupist();
      await result.current.selectLoupist(second!.id);
    });
    expect(result.current.failedSelectionId).toBe(second!.id);
    expect(result.current.selectedLoupist?.id).toBe(first!.id);

    await act(async () => {
      releaseDelete();
      await deletePromise;
    });

    expect(result.current.selectedLoupist).toBeNull();
    expect(result.current.failedSelectionId).toBe(second!.id);
    expect(closeWorkspace).toHaveBeenCalled();
    expect(result.current.loupists.map((item) => item.id)).not.toContain(first!.id);
  });

  it("does not erase a newly created Loupist when a delayed availability or initial list response lands", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const initialSnapshot = await bridge.loupistList();
    let resolveInitial!: (value: typeof initialSnapshot) => void;
    const listSpy = vi.spyOn(bridge, "loupistList")
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }));

    const { result } = renderDirectory(bridge);
    let createdId: string | null = null;
    await act(async () => {
      createdId = await result.current.addLoupist({ name: "Early desk" });
    });
    expect(createdId).toBeTruthy();
    expect(result.current.selectedLoupist?.id).toBe(createdId);

    // Delayed initial list response missing Early desk must merge without dropping Early desk or yanking selection.
    await act(async () => {
      resolveInitial(initialSnapshot);
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.loupists.length).toBe(initialSnapshot.length + 1));
    expect(result.current.loupists.map((item) => item.id)).toContain(createdId!);
    expect(result.current.selectedLoupist?.id).toBe(createdId);

    // Delayed refreshLoupistAvailability response started before another addLoupist must not wipe out the newer Loupist.
    let resolveRefresh!: (value: typeof initialSnapshot) => void;
    listSpy.mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    let refreshPromise!: Promise<unknown>;
    let secondCreatedId: string | null = null;
    await act(async () => {
      refreshPromise = result.current.refreshLoupistAvailability(initialSnapshot[0]!.id);
      secondCreatedId = await result.current.addLoupist({ name: "Late desk" });
    });
    expect(secondCreatedId).toBeTruthy();

    await act(async () => {
      resolveRefresh(initialSnapshot);
      await refreshPromise;
    });
    expect(result.current.loupists.map((item) => item.id)).toContain(createdId!);
    expect(result.current.loupists.map((item) => item.id)).toContain(secondCreatedId!);
    expect(result.current.selectedLoupist?.id).toBe(secondCreatedId);
  });

  it("discards a stale availability read that started before reconnectLoupist succeeded", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const [first] = await bridge.loupistList();
    const unavailable = {
      ...first!,
      workspace_path: "/Users/research/missing",
      availability: { status: "workspace_unavailable" as const },
    };
    const reconnected = {
      ...first!,
      workspace_path: "/Users/research/reconnected",
      availability: { status: "available" as const },
    };
    let resolveAvailability!: (value: typeof unavailable[]) => void;
    vi.spyOn(bridge, "loupistList")
      .mockResolvedValueOnce([unavailable])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveAvailability = resolve; }));
    const originalSelect = bridge.loupistSelect.bind(bridge);
    let currentLoupist: typeof unavailable | typeof reconnected = unavailable;
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => ({
      ...(await originalSelect(id)),
      loupist: currentLoupist,
    }));
    vi.spyOn(bridge, "loupistReconnect").mockImplementation(async () => {
      currentLoupist = reconnected;
      return reconnected;
    });

    const { result } = renderDirectory(bridge);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedLoupist?.availability.status).toBe("workspace_unavailable");

    let refreshResult: unknown;
    let refreshPromise!: Promise<unknown>;
    await act(async () => {
      refreshPromise = result.current.refreshLoupistAvailability(first!.id);
      await result.current.reconnectLoupist("/Users/research/reconnected");
    });
    expect(result.current.selectedLoupist).toMatchObject({
      id: first!.id,
      workspace_path: "/Users/research/reconnected",
      availability: { status: "available" },
    });

    await act(async () => {
      resolveAvailability([unavailable]);
      refreshResult = await refreshPromise;
    });

    expect(refreshResult).toMatchObject({
      id: first!.id,
      workspace_path: "/Users/research/reconnected",
      availability: { status: "available" },
    });
    expect(result.current.selectedLoupist).toMatchObject({
      id: first!.id,
      workspace_path: "/Users/research/reconnected",
      availability: { status: "available" },
    });
    expect(result.current.loupists[0]).toMatchObject({
      id: first!.id,
      workspace_path: "/Users/research/reconnected",
      availability: { status: "available" },
    });
  });

  it("does not select a sole Loupist that was deleted during startup activity hydration", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const [sole] = await bridge.loupistList();
    vi.spyOn(bridge, "loupistList").mockResolvedValueOnce([sole!]);
    const select = vi.spyOn(bridge, "loupistSelect");
    let releaseHydration!: () => void;
    const hydrationGate = new Promise<void>((resolve) => { releaseHydration = resolve; });

    const { result } = renderHook(() => {
      const chat = useChatSessions(bridge);
      vi.spyOn(chat.runRegistry, "hydrateActivities").mockImplementation(() => hydrationGate);
      return useLoupistDirectory(bridge, {
        chat,
        removeLoupistSessions: noopAsync,
        closeWorkspace: noop,
        onSelectionStarted: noop,
      });
    });

    await waitFor(() => expect(result.current.loupists.map((item) => item.id)).toEqual([sole!.id]));
    expect(select).not.toHaveBeenCalled();

    // Select and delete the sole Loupist while startup hydrateActivities is still suspended.
    await act(async () => {
      await result.current.selectLoupist(sole!.id);
    });
    expect(select).toHaveBeenCalledTimes(1);
    await act(async () => {
      await result.current.deleteLoupist();
    });
    expect(result.current.loupists).toEqual([]);
    expect(result.current.selectedLoupist).toBeNull();

    await act(async () => {
      releaseHydration();
      await hydrationGate;
    });

    expect(select).toHaveBeenCalledTimes(1);
    expect(result.current.selectedLoupist).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("does not put a removed Loupist back in the list or the header when a later snapshot still contains it", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const { result } = renderDirectory(bridge);

    await waitFor(() => expect(result.current.loading).toBe(false));
    const stale = result.current.loupists.map((item) => ({ ...item }));
    const [removed, sibling] = stale;
    expect(removed).toBeDefined();
    expect(sibling).toBeDefined();
    expect(result.current.selectedLoupist?.id).toBe(removed!.id);

    await act(async () => {
      await result.current.deleteLoupist();
    });
    expect(result.current.loupists.map((item) => item.id)).not.toContain(removed!.id);
    expect(result.current.selectedLoupist?.id).toBe(sibling!.id);

    // A list read that starts after the delete can still describe the pre-delete
    // membership. That response must not restore the removed Loupist to the switcher.
    const list = vi.spyOn(bridge, "loupistList");
    list.mockResolvedValueOnce(stale);
    await act(async () => {
      await result.current.refreshLoupistAvailability(sibling!.id);
    });

    expect(result.current.loupists.map((item) => item.id)).not.toContain(removed!.id);
    expect(result.current.loupists.map((item) => item.id)).toContain(sibling!.id);
    expect(result.current.selectedLoupist?.id).toBe(sibling!.id);
    expect(result.current.selectedLoupist?.id).not.toBe(removed!.id);

    const remaining = result.current.loupists.map((item) => item.id);
    while (result.current.selectedLoupist) {
      await act(async () => {
        await result.current.deleteLoupist();
      });
    }
    expect(result.current.loupists).toEqual([]);
    expect(result.current.selectedLoupist).toBeNull();

    list.mockResolvedValueOnce(stale);
    await act(async () => {
      await result.current.refreshLoupistAvailability(remaining[0] ?? removed!.id);
    });

    expect(result.current.loupists).toEqual([]);
    expect(result.current.selectedLoupist).toBeNull();
  });

  it("drops a deleted Loupist from an in-flight list snapshot that returns after the delete", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const { result, rerender } = renderHook(
      ({ closeWorkspace }: { closeWorkspace: () => void }) => {
        const chat = useChatSessions(bridge);
        return useLoupistDirectory(bridge, {
          chat,
          removeLoupistSessions: noopAsync,
          closeWorkspace,
          onSelectionStarted: noop,
        });
      },
      { initialProps: { closeWorkspace: noop } },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    const stale = result.current.loupists.map((item) => ({ ...item }));
    const removed = result.current.selectedLoupist;
    expect(removed).toBeTruthy();

    let resolveList!: (value: typeof stale) => void;
    const pendingList = new Promise<typeof stale>((resolve) => { resolveList = resolve; });
    vi.spyOn(bridge, "loupistList").mockImplementation(() => pendingList);
    rerender({ closeWorkspace: () => {} });

    await act(async () => {
      await result.current.deleteLoupist();
    });
    expect(result.current.loupists.map((item) => item.id)).not.toContain(removed!.id);

    await act(async () => {
      resolveList(stale);
      await Promise.resolve();
    });

    expect(result.current.loupists.map((item) => item.id)).not.toContain(removed!.id);
    expect(result.current.selectedLoupist?.id).not.toBe(removed!.id);
  });
});
