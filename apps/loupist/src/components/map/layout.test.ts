import { act, renderHook } from "@testing-library/react";
import { frozenLayout, MAX_RETAINED_COORDS_PER_OWNER, retainedCoordinateCount, useFrozenLayout } from "./layout";
import { buildAdjacency, computeLayoutPoints, type LayoutWorkerRequest, type LayoutWorkerResponse } from "./layoutCore";
import type { KnowledgeMapEdge, KnowledgeMapNode } from "../../contracts/knowledge";

const node = (id: string): KnowledgeMapNode => ({ id, label: id, kind: "entity", degree: 1, watched: false });

it('freezes warm-up positions and preserves existing nodes across refresh and reopening', () => {
  const nodes = [node('a'), node('b')];
  const edges = [{ id: 'edge', kind: 'claim' as const, source: 'a', target: 'b' }];
  const first = frozenLayout('layout-loupist', 'revision-1', nodes, edges);
  expect(first.every((n) => Number.isFinite(n.x) && n.fx === n.x && n.fy === n.y)).toBe(true);
  expect(frozenLayout('layout-loupist', 'revision-1', nodes, edges)).toEqual(first);
  const updated = frozenLayout('layout-loupist', 'revision-2', [...nodes, node('c')], [...edges, { ...edges[0], id: 'new', target: 'c' }]);
  expect(updated.slice(0, 2)).toEqual(first);
  expect(Math.hypot(updated[2].x - first[0].x, updated[2].y - first[0].y)).toBeLessThan(150);
  expect(frozenLayout('layout-loupist', 'revision-1', nodes, edges)).toEqual(first);
});

it('places a name with values reported about it, which name it in both roles', () => {
  // KRW-BTC as one Farside table left it: six reported flows, each a claim from the name to itself, and one holder.
  const nodes = [node('krw-btc'), node('strategy'), node('other')];
  const edges = [
    ...Array.from({ length: 6 }, (_, index) => ({ id: `flow-${index}`, kind: 'claim' as const, source: 'krw-btc', target: 'krw-btc', relation: 'REPORTS' })),
    { id: 'owns', kind: 'claim' as const, source: 'strategy', target: 'krw-btc', relation: 'OWNS' },
  ];
  const placed = frozenLayout('layout-self-claims', 'revision-1', nodes, edges);
  // A name at NaN drew no dot, and in the dark theme its glow threw and took the whole canvas down.
  expect(placed.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
});

it('keeps names without relationships just outside a large drawing, not in a far ring round it', () => {
  // 320 names joined by 500 relationships, the busiest names gaining the most, and 40 names with none.
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const nodes = Array.from({ length: 360 }, (_, index) => node(`n${index}`));
  const ends = [0], pairs: [number, number][] = [];
  for (let index = 1; index < 320; index++) { const target = ends[Math.floor(random() * ends.length)]!; pairs.push([index, target]); ends.push(index, target); }
  while (pairs.length < 500) { const source = Math.floor(random() * 320), target = ends[Math.floor(random() * ends.length)]!; if (source !== target) pairs.push([source, target]); }
  const edges = pairs.map(([source, target], index) => ({ id: `e${index}`, kind: 'claim' as const, source: `n${source}`, target: `n${target}` }));
  const placed = frozenLayout('layout-unlinked', 'revision-1', nodes, edges);
  const distance = (item: (typeof placed)[number]) => Math.hypot(item.x, item.y);
  // Nine in ten linked names lie within this distance of the middle.
  const linked = placed.slice(0, 320).map(distance).sort((a, b) => a - b)[288]!;
  const alone = placed.slice(320).reduce((sum, item) => sum + distance(item), 0) / 40;
  // Unbounded repulsion held them half as far out again (1.5×); now they sit at the drawing's rim.
  expect(alone).toBeLessThan(linked * 1.35);
});

it('builds a single-pass adjacency index for seeding and handles 1,000-node incremental layouts cleanly', () => {
  const adjacency = buildAdjacency([
    { source: "a", target: "b", drawn: true },
    { source: "a", target: "a", drawn: false },
    { source: "b", target: "c", drawn: true },
  ]);
  expect(adjacency.get("a")).toEqual(["b", "a"]);
  expect(adjacency.get("b")).toEqual(["a", "c"]);
  expect(adjacency.get("c")).toEqual(["b"]);

  // 1,000 nodes + 2,000 edges initial & incremental revision stay finite and deterministic.
  const nodes: KnowledgeMapNode[] = Array.from({ length: 1000 }, (_, i) => node(`n-${i}`));
  const edges: KnowledgeMapEdge[] = Array.from({ length: 2000 }, (_, i) => ({
    id: `e-${i}`,
    kind: "claim",
    source: `n-${i % 1000}`,
    target: `n-${(i * 7 + 1) % 1000}`,
  }));
  const first = frozenLayout("layout-1k", "rev-1", nodes, edges);
  expect(first).toHaveLength(1000);
  expect(first.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
  const next = frozenLayout(
    "layout-1k",
    "rev-2",
    [...nodes, node("n-1000")],
    [...edges, { id: "e-new", kind: "claim", source: "n-0", target: "n-1000" }],
  );
  expect(next).toHaveLength(1001);
  expect(next[0]).toEqual(first[0]);
});

it('runs off-thread in a Web Worker, supersedes stale revisions, preserves previous positions while computing, and falls back without Worker', () => {
  // 1. Synchronous fallback when Worker is absent (Node/Vitest default).
  const nodesA = [node("w-a"), node("w-b")];
  const edgesA: KnowledgeMapEdge[] = [{ id: "e-ab", kind: "claim", source: "w-a", target: "w-b" }];
  const fallback = renderHook(
    ({ rev, n, e }) => useFrozenLayout("worker-fallback", rev, n, e),
    { initialProps: { rev: "r1", n: nodesA, e: edgesA } },
  );
  expect(fallback.result.current).toHaveLength(2);
  expect(fallback.result.current.every((item) => Number.isFinite(item.x))).toBe(true);
  fallback.unmount();

  // 2. Worker lifecycle: async resolution, superseding stale revision, keeping previous positions painted.
  const instances: MockWorker[] = [];
  class MockWorker {
    onmessage: ((event: MessageEvent<LayoutWorkerResponse>) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    terminated = false;
    requests: LayoutWorkerRequest[] = [];
    constructor(_url: string | URL, _options?: WorkerOptions) {
      instances.push(this);
    }
    postMessage(request: LayoutWorkerRequest) {
      this.requests.push(request);
    }
    terminate() {
      this.terminated = true;
    }
    deliver(request: LayoutWorkerRequest) {
      const prev = request.previous ? new Map(request.previous) : null;
      const computed = computeLayoutPoints(request.nodes, request.edges, prev);
      this.onmessage?.({
        data: { token: request.token, entries: [...computed.entries()] },
      } as MessageEvent<LayoutWorkerResponse>);
    }
  }
  const originalWorker = globalThis.Worker;
  vi.stubGlobal("Worker", MockWorker);
  try {
    const nodes1 = [node("wa"), node("wb")];
    const edges1: KnowledgeMapEdge[] = [{ id: "e1", kind: "claim", source: "wa", target: "wb" }];
    const nodes2 = [...nodes1, node("wc")];
    const edges2: KnowledgeMapEdge[] = [...edges1, { id: "e2", kind: "claim", source: "wb", target: "wc" }];
    const nodes3 = [...nodes2, node("wd")];
    const edges3: KnowledgeMapEdge[] = [...edges2, { id: "e3", kind: "claim", source: "wc", target: "wd" }];

    const hook = renderHook(
      ({ rev, n, e }) => useFrozenLayout("worker-loupist", rev, n, e),
      { initialProps: { rev: "rev-1", n: nodes1, e: edges1 } },
    );
    expect(instances).toHaveLength(1);
    expect(instances[0]!.requests).toHaveLength(1);
    act(() => { instances[0]!.deliver(instances[0]!.requests[0]!); });
    expect(hook.result.current).toHaveLength(2);
    const rev1Positions = hook.result.current;

    // Revision 2 starts computing in worker; previous positions for wa & wb stay painted smoothly.
    hook.rerender({ rev: "rev-2", n: nodes2, e: edges2 });
    expect(hook.result.current.map((item) => item.id)).toEqual(["wa", "wb"]);
    expect(hook.result.current).toEqual(rev1Positions);
    const rev2Worker = instances.at(-1)!;
    const staleReq = rev2Worker.requests.at(-1)!;

    // Revision 3 supersedes Revision 2 before it returns: stale worker is terminated cleanly.
    hook.rerender({ rev: "rev-3", n: nodes3, e: edges3 });
    expect(rev2Worker.terminated).toBe(true);
    const rev3Worker = instances.at(-1)!;
    expect(rev3Worker).not.toBe(rev2Worker);

    // Even if a stale response somehow arrives, its old token is ignored.
    act(() => { rev2Worker.deliver(staleReq); });
    expect(hook.result.current.map((item) => item.id)).toEqual(["wa", "wb"]);

    // Delivering revision 3 commits all 4 nodes and preserves rev-1 coordinates for wa & wb.
    act(() => { rev3Worker.deliver(rev3Worker.requests[0]!); });
    expect(hook.result.current.map((item) => item.id)).toEqual(["wa", "wb", "wc", "wd"]);
    expect(hook.result.current.slice(0, 2)).toEqual(rev1Positions);

    // Narrowing to a 1-hop ego subset already in cache returns synchronously without posting to the worker.
    const countBefore = rev3Worker.requests.length;
    hook.rerender({ rev: "rev-3", n: [node("wa"), node("wb")], e: edges1 });
    expect(rev3Worker.requests.length).toBe(countBefore);
    expect(hook.result.current).toEqual(rev1Positions);

    hook.unmount();
    expect(rev3Worker.terminated).toBe(true);
  } finally {
    vi.stubGlobal("Worker", originalWorker);
  }
});

it("sends only current-node previous coordinates across the worker boundary over 128 disjoint views and bounds owner history", () => {
  const instances: DisjointMockWorker[] = [];
  const responses: LayoutWorkerResponse[] = [];
  class DisjointMockWorker {
    onmessage: ((event: MessageEvent<LayoutWorkerResponse>) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    terminated = false;
    requests: LayoutWorkerRequest[] = [];
    constructor(_url: string | URL, _options?: WorkerOptions) {
      instances.push(this);
    }
    postMessage(request: LayoutWorkerRequest) {
      this.requests.push(request);
      const prev = request.previous ? new Map(request.previous) : null;
      const computed = computeLayoutPoints(request.nodes, request.edges, prev);
      const response: LayoutWorkerResponse = { token: request.token, entries: [...computed.entries()] };
      responses.push(response);
      this.onmessage?.({ data: response } as MessageEvent<LayoutWorkerResponse>);
    }
    terminate() {
      this.terminated = true;
    }
  }
  const originalWorker = globalThis.Worker;
  vi.stubGlobal("Worker", DisjointMockWorker);
  try {
    const owner = "worker-disjoint-128";
    const hook = renderHook(
      ({ rev, n }) => useFrozenLayout(owner, rev, n, []),
      { initialProps: { rev: "r-0", n: [node("disjoint-0")] } },
    );
    for (let i = 1; i < 128; i += 1) {
      hook.rerender({ rev: `r-${i}`, n: [node(`disjoint-${i}`)] });
    }
    const allRequests = instances.flatMap((worker) => worker.requests);
    expect(allRequests).toHaveLength(128);
    // No unrelated historical coordinates are ever copied into worker requests or returned in worker responses.
    expect(allRequests.every((req) => req.previous === null)).toBe(true);
    expect(responses).toHaveLength(128);
    expect(responses.every((res) => res.entries.length === 1)).toBe(true);
    expect(retainedCoordinateCount(owner)).toBe(128);
    hook.unmount();
  } finally {
    vi.stubGlobal("Worker", originalWorker);
  }

  // Exceeding the per-owner cap bounds retained historical coordinates strictly via LRU eviction.
  const cappedOwner = "bounded-lru-owner";
  const batchSize = 500;
  for (let batch = 0; batch < 5; batch += 1) {
    const batchNodes = Array.from({ length: batchSize }, (_, i) => node(`lru-${batch}-${i}`));
    frozenLayout(cappedOwner, `lru-rev-${batch}`, batchNodes, []);
  }
  expect(retainedCoordinateCount(cappedOwner)).toBeLessThanOrEqual(MAX_RETAINED_COORDS_PER_OWNER);
});
