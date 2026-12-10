import { act, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { MockLoupistBridge } from "../bridge/mockBridge";
import type { GraphProcessingView, KnowledgeCatalog } from "../types";
import { ACTIVE_PROGRESS_POLL_MS, useMapCatalog, WAITING_PROGRESS_POLL_MS } from "./useMapCatalog";

afterEach(() => vi.useRealTimers());

it("keeps the new owner's catalog and readiness when both old reads complete late", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [first, next] = await bridge.loupistList();
  const firstRequest = { loupistId: first!.id };
  const nextRequest = { loupistId: next!.id };
  const [firstCatalog, firstSettings, nextCatalog, nextSettings] = await Promise.all([
    bridge.knowledgeCatalog(firstRequest),
    bridge.knowledgeGraphSettingsGet(firstRequest),
    bridge.knowledgeCatalog(nextRequest),
    bridge.knowledgeGraphSettingsGet(nextRequest),
  ]);
  let resolveCatalog!: (value: KnowledgeCatalog) => void;
  let resolveSettings!: (value: GraphProcessingView) => void;
  const catalog = vi.spyOn(bridge, "knowledgeCatalog")
    .mockReturnValueOnce(new Promise(resolve => { resolveCatalog = resolve; }))
    .mockResolvedValue(nextCatalog);
  const settings = vi.spyOn(bridge, "knowledgeGraphSettingsGet")
    .mockReturnValueOnce(new Promise(resolve => { resolveSettings = resolve; }))
    .mockResolvedValue(nextSettings);
  const { result, rerender } = renderHook(({ loupistId }) => useMapCatalog(bridge, loupistId), { initialProps: firstRequest });
  expect(catalog).toHaveBeenCalledWith(firstRequest);
  expect(settings).toHaveBeenCalledWith(firstRequest);

  rerender(nextRequest);
  await waitFor(() => expect(result.current.catalog).toBe(nextCatalog));
  expect(result.current.processing.readiness).toBe(nextSettings.readiness);
  await act(async () => {
    resolveCatalog(firstCatalog);
    resolveSettings(firstSettings);
  });
  expect(result.current.catalog).toBe(nextCatalog);
  expect(result.current.processing.readiness).toBe(nextSettings.readiness);
});

it("waits for both reads before polling and keeps the last readiness when a poll fails", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [owner] = await bridge.loupistList();
  const request = { loupistId: owner!.id };
  const [catalog, settings] = await Promise.all([bridge.knowledgeCatalog(request), bridge.knowledgeGraphSettingsGet(request)]);
  const [source, ...otherSources] = catalog.sources;
  const [object, ...otherObjects] = source!.objects;
  const queued = { ...object!, processing: { jobId: object!.id, status: "queued", error: null } };
  const pending = { ...catalog, sources: [{ ...source!, objects: [queued, ...otherObjects] }, ...otherSources] };
  vi.useFakeTimers();
  let resolveSettings!: (value: GraphProcessingView) => void;
  const readCatalog = vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue(pending);
  const readSettings = vi.spyOn(bridge, "knowledgeGraphSettingsGet")
    .mockReturnValueOnce(new Promise(resolve => { resolveSettings = resolve; }))
    .mockRejectedValue(new Error("Graph settings unavailable"));
  const { result } = renderHook(() => useMapCatalog(bridge, request.loupistId, 3));

  await act(async () => {});
  expect(result.current.catalog).toBe(pending);
  expect(result.current.processing.pending).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(readCatalog).toHaveBeenCalledOnce();
  expect(readSettings).toHaveBeenCalledOnce();

  const readySettings: GraphProcessingView = {
    ...settings,
    readiness: { ...settings.readiness, status: "ready" },
  };
  await act(async () => resolveSettings(readySettings));
  await act(async () => vi.advanceTimersByTimeAsync(2_500));
  expect(readCatalog).toHaveBeenCalledTimes(2);
  expect(readSettings).toHaveBeenCalledTimes(2);
  expect(result.current.processing.readiness).toBe(readySettings.readiness);
  expect(result.current.refreshKey).toBe(3);
  await act(async () => result.current.reload());
  expect(result.current.refreshKey).toBe(4);
});

it("pauses progress polling while hidden and uses slower fallback cadence when waiting", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [owner] = await bridge.loupistList();
  const request = { loupistId: owner!.id };
  const [catalog, settings] = await Promise.all([
    bridge.knowledgeCatalog(request),
    bridge.knowledgeGraphSettingsGet(request),
  ]);
  const [source, ...otherSources] = catalog.sources;
  const [object, ...otherObjects] = source!.objects;
  const queued = { ...object!, processing: { jobId: object!.id, status: "queued", error: null } };
  const pending = { ...catalog, sources: [{ ...source!, objects: [queued, ...otherObjects] }, ...otherSources] };
  const waitingSettings: GraphProcessingView = {
    ...settings,
    readiness: { ...settings.readiness, status: "model_required", note: "awaiting_provider" },
  };
  vi.useFakeTimers();
  const readCatalog = vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue(pending);
  vi.spyOn(bridge, "knowledgeGraphSettingsGet").mockResolvedValue(waitingSettings);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");

  const { result, unmount } = renderHook(() => useMapCatalog(bridge, request.loupistId));
  await act(async () => {});
  expect(result.current.processing.pending).toBe(true);
  expect(result.current.processing.activity.kind).toBe("waiting");
  expect(readCatalog).toHaveBeenCalledTimes(1);

  // Hidden: zero background polls even across a long idle duration.
  await act(async () => vi.advanceTimersByTimeAsync(WAITING_PROGRESS_POLL_MS * 2));
  expect(readCatalog).toHaveBeenCalledTimes(1);

  // Returning to visible triggers an immediate refresh, then waits WAITING_PROGRESS_POLL_MS.
  visibility.mockReturnValue("visible");
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(readCatalog).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(ACTIVE_PROGRESS_POLL_MS * 2));
  expect(readCatalog).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(WAITING_PROGRESS_POLL_MS - ACTIVE_PROGRESS_POLL_MS * 2));
  expect(readCatalog).toHaveBeenCalledTimes(3);
  unmount();
});

it("reuses identical stamped catalogs across polls but emits a fresh catalog reference on unstamped polls", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [owner] = await bridge.loupistList();
  const request = { loupistId: owner!.id };
  const [catalog, settings] = await Promise.all([
    bridge.knowledgeCatalog(request),
    bridge.knowledgeGraphSettingsGet(request),
  ]);
  let version: string | undefined = "stamp-1";
  vi.spyOn(bridge, "knowledgeCatalog").mockImplementation(async () => structuredClone({ ...catalog, mapContentVersion: version }));
  vi.spyOn(bridge, "knowledgeGraphSettingsGet").mockResolvedValue({
    ...settings,
    readiness: { ...settings.readiness, status: "recovering" },
  });
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useMapCatalog(bridge, request.loupistId));
  await act(async () => {});
  const stampedFirst = result.current.catalog;
  expect(stampedFirst?.mapContentVersion).toBe("stamp-1");

  // Stamped poll with identical content preserves the catalog reference.
  await act(async () => vi.advanceTimersByTimeAsync(ACTIVE_PROGRESS_POLL_MS));
  expect(result.current.catalog).toBe(stampedFirst);

  // Unstamped polls (busy writer) emit a fresh reference on every poll so off-head changes refresh.
  version = undefined;
  await act(async () => vi.advanceTimersByTimeAsync(ACTIVE_PROGRESS_POLL_MS));
  const unstampedFirst = result.current.catalog;
  expect(unstampedFirst).not.toBe(stampedFirst);
  await act(async () => vi.advanceTimersByTimeAsync(ACTIVE_PROGRESS_POLL_MS));
  expect(result.current.catalog).not.toBe(unstampedFirst);
  unmount();
});
