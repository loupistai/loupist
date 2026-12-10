import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useMapCatalog } from "../../app/useMapCatalog";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { PreviewBridge } from "../../preview/fixtures";
import { useMapData, useMapDetail, WorldAsOfContext } from "./useMapData";

it("polls pending work without rereading an unchanged overview, and refreshes non-World changes at the chosen cutoff", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  const request = { loupistId: owner };
  const [catalog, settings, map] = await Promise.all([
    bridge.knowledgeCatalog(request), bridge.knowledgeGraphSettingsGet(request), bridge.knowledgeMap(request),
  ]);
  let version = "first";
  const catalogRead = vi.spyOn(bridge, "knowledgeCatalog").mockImplementation(async () => ({
    ...catalog, mapContentVersion: version,
  }));
  vi.spyOn(bridge, "knowledgeGraphSettingsGet").mockResolvedValue({
    ...settings, readiness: { ...settings.readiness, status: "recovering" },
  });
  const overview = vi.spyOn(bridge, "knowledgeMap").mockResolvedValue(map);
  let cutoff: string | undefined;
  function Wrapper({ children }: { children: ReactNode }) {
    return <WorldAsOfContext.Provider value={cutoff}>{children}</WorldAsOfContext.Provider>;
  }

  vi.useFakeTimers();
  try {
    const { result, rerender } = renderHook(() => {
      const state = useMapCatalog(bridge, owner);
      const data = useMapData(bridge, owner, state.refreshKey, !!state.catalog, state.catalog ?? undefined);
      return { data, reload: state.reload };
    }, { wrapper: Wrapper });
    await act(async () => {});
    expect(overview).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(catalogRead).toHaveBeenCalledTimes(2);
    expect(overview).toHaveBeenCalledTimes(1);

    cutoff = "2025-01-01";
    rerender();
    await act(async () => {});
    expect(overview).toHaveBeenCalledTimes(2);
    expect(overview).toHaveBeenLastCalledWith(expect.objectContaining({ loupistId: owner, asOf: cutoff }));
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(overview).toHaveBeenCalledTimes(2);
    version = "journal-updated-at-same-world-head";
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(overview).toHaveBeenCalledTimes(3);
    expect(overview).toHaveBeenLastCalledWith(expect.objectContaining({ loupistId: owner, asOf: cutoff }));
    overview.mockRejectedValueOnce(new Error("temporarily unavailable"));
    await act(async () => result.current.reload());
    expect(overview).toHaveBeenCalledTimes(4);
    expect(result.current.data.error).toBe(true);
    await act(async () => result.current.data.retry());
    expect(overview).toHaveBeenCalledTimes(5);
    expect(result.current.data.error).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
it('ignores late maps when the Loupist changes', async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const map = await bridge.knowledgeMap({ loupistId: 'loupist-quality' });
  let resolve!: (value: typeof map) => void;
  vi.spyOn(bridge, 'knowledgeMap').mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const { result, rerender } = renderHook(({ loupistId }) => useMapData(bridge, loupistId, 0), { initialProps: { loupistId: 'loupist-quality' } });
  rerender({ loupistId: 'loupist-empty' });
  await waitFor(() => expect(result.current.map?.nodes).toEqual([]));
  await act(async () => resolve(map));
  expect(result.current.map?.nodes).toEqual([]);
});

it("refreshes unversioned catalog responses and clears a replaced World's overview before its new read completes", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = (await bridge.loupistList())[0]!.id;
  const catalog = await bridge.knowledgeCatalog({ loupistId });
  const map = await bridge.knowledgeMap({ loupistId });
  const overview = vi.spyOn(bridge, "knowledgeMap").mockResolvedValue(map);
  const { result, rerender } = renderHook(({ snapshot }) => useMapData(bridge, loupistId, 0, true, snapshot), {
    initialProps: { snapshot: catalog },
  });
  await waitFor(() => expect(result.current.map).toBe(map));
  rerender({ snapshot: { ...catalog } });
  await waitFor(() => expect(overview).toHaveBeenCalledTimes(2));
  let settle!: (value: typeof map) => void;
  overview.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
  rerender({ snapshot: { ...catalog, worlds: [{ ...catalog.worlds[0]!, recordId: "replacement-world" }] } });
  expect(result.current.map).toBeUndefined();
  await act(async () => settle({ ...map, worldRevisionId: "replacement-revision" }));
  expect(result.current.map?.worldRevisionId).toBe("replacement-revision");
});

const location = { surface: "world" as const, loupistId: "loupist-quality", recordId: "preview-world", revisionId: "first" };

it("advances the overview before showing a detail from a newer revision", async () => {
  const bridge = new PreviewBridge({ delay_ms: 0 });
  const read = bridge.knowledgeWorldQuery.bind(bridge);
  const query = vi.spyOn(bridge, "knowledgeWorldQuery").mockImplementation(async request => ({ ...await read(request), revisionId: "second" }));
  const advance = vi.fn();
  const { result, rerender } = renderHook(({ revisionId }) => useMapDetail(bridge, { ...location, revisionId }, "preview-node-0", "node", advance), { initialProps: { revisionId: "first" } });

  await waitFor(() => expect(advance).toHaveBeenCalledOnce());
  expect(result.current.graph).toBeUndefined();
  expect(result.current.error).toBe(false);
  rerender({ revisionId: "second" });
  expect(result.current.graph?.revisionId).toBe("second");
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ revisionId: "second", centerNodeId: "preview-node-0" }));
});

it("retries busy reads twice and asks the host again after a terminal failure", async () => {
  const bridge = new PreviewBridge({ delay_ms: 0 });
  const read = bridge.knowledgeWorldQuery.bind(bridge);
  const query = vi.spyOn(bridge, "knowledgeWorldQuery").mockRejectedValue({ code: "world_busy" });
  const { result } = renderHook(() => useMapDetail(bridge, location, "claim-id", "claim"));

  expect(result.current.error).toBe(false);
  await waitFor(() => expect(result.current.error).toBe(true));
  expect(query).toHaveBeenCalledTimes(3);
  query.mockImplementation(async request => ({ ...await read(request), revisionId: "latest" }));
  await act(() => result.current.retry());
  expect(result.current.graph?.revisionId).toBe("latest");
  expect(result.current.error).toBe(false);
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ centerClaimId: "claim-id" }));
});

it("surfaces a real read failure after one attempt", async () => {
  const bridge = new PreviewBridge({ delay_ms: 0 });
  const query = vi.spyOn(bridge, "knowledgeWorldQuery").mockRejectedValue({ code: "unauthorized" });
  const { result } = renderHook(() => useMapDetail(bridge, location, "preview-node-0"));
  await waitFor(() => expect(result.current.error).toBe(true));
  expect(query).toHaveBeenCalledOnce();
});

it("rereads watchlist changes across repeated unstamped catalog polls while keeping unchanged overviews stable", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  const request = { loupistId: owner };
  const [catalog, settings, map] = await Promise.all([
    bridge.knowledgeCatalog(request),
    bridge.knowledgeGraphSettingsGet(request),
    bridge.knowledgeMap(request),
  ]);
  let watched = false;
  const catalogRead = vi.spyOn(bridge, "knowledgeCatalog").mockImplementation(async () => structuredClone({
    ...catalog,
    mapContentVersion: undefined,
  }));
  vi.spyOn(bridge, "knowledgeGraphSettingsGet").mockResolvedValue({
    ...settings,
    readiness: { ...settings.readiness, status: "recovering" },
  });
  const overview = vi.spyOn(bridge, "knowledgeMap").mockImplementation(async () => ({
    ...map,
    nodes: map.nodes.map((node, index) => (index === 0 ? { ...node, watched } : node)),
  }));
  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => {
      const catalogState = useMapCatalog(bridge, owner);
      return useMapData(bridge, owner, catalogState.refreshKey, !!catalogState.catalog, catalogState.catalog ?? undefined);
    });
    await act(async () => {});
    const initialMap = result.current.map;
    expect(initialMap?.nodes[0]?.watched).toBe(false);
    expect(overview).toHaveBeenCalledTimes(1);

    // Unchanged unstamped poll still checks the host but keeps the exact same map object reference.
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(catalogRead).toHaveBeenCalledTimes(2);
    expect(overview).toHaveBeenCalledTimes(2);
    expect(result.current.map).toBe(initialMap);

    // A watchlist change at the same World head is picked up on the next unstamped poll without waiting for a stamp.
    watched = true;
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(catalogRead).toHaveBeenCalledTimes(3);
    expect(overview).toHaveBeenCalledTimes(3);
    expect(result.current.map?.nodes[0]?.watched).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
