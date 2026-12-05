import { act, renderHook, waitFor } from "@testing-library/react";
import { MockLoupistBridge } from "../bridge/mockBridge";
import type { GraphProcessingView, KnowledgeCatalog } from "../types";
import { useMapCatalog } from "./useMapCatalog";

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

  await act(async () => resolveSettings(settings));
  await act(async () => vi.advanceTimersByTimeAsync(2_500));
  expect(readCatalog).toHaveBeenCalledTimes(2);
  expect(readSettings).toHaveBeenCalledTimes(2);
  expect(result.current.processing.readiness).toBe(settings.readiness);
  expect(result.current.refreshKey).toBe(3);
  await act(async () => result.current.reload());
  expect(result.current.refreshKey).toBe(4);
});
