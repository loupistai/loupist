import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";

export type MapPoint = { x: number; y: number };

export type LayoutNodeInput = {
  id: string;
  radius: number;
};

export type LayoutEdgeInput = {
  source: string;
  target: string;
  drawn: boolean;
};

export type LayoutWorkerRequest = {
  token: number;
  nodes: LayoutNodeInput[];
  edges: LayoutEdgeInput[];
  previous: [string, MapPoint][] | null;
};

export type LayoutWorkerResponse = {
  token: number;
  entries: [string, MapPoint][];
};

/** How far, in layout units, one name's repulsion reaches: five link lengths. */
const MAX_PUSH = 200;

const hash = (id: string) =>
  [...id].reduce((n, c) => Math.imul(n ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);

/**
 * Single-pass O(E) undirected adjacency list for neighbor-based seeding.
 * Preserves duplicate edges and self-loops consistently with a direct edge filter.
 */
export function buildAdjacency(edges: readonly LayoutEdgeInput[]): Map<string, string[]> {
  const adjacency = new Map<string, string[]>();
  const add = (from: string, to: string) => {
    const list = adjacency.get(from);
    if (list) list.push(to);
    else adjacency.set(from, [to]);
  };
  for (const edge of edges) {
    add(edge.source, edge.target);
    if (edge.target !== edge.source) add(edge.target, edge.source);
  }
  return adjacency;
}

/**
 * Deterministic d3-force layout returning `[id, MapPoint]` entries for `nodes`
 * merged over any previously frozen coordinates. Runs identically on the main
 * thread (synchronous fallback) and inside `layout.worker.ts`.
 */
export function computeLayoutPoints(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  previous?: ReadonlyMap<string, MapPoint> | null,
): Map<string, MapPoint> {
  const hasPrevious = !!previous && previous.size > 0;
  const ids = new Set(nodes.map((n) => n.id));
  // A value reported about one name links it to itself and pulls it nowhere. As a link of length zero,
  // with this fixed random source, it made d3's link force divide by zero and put the name at NaN.
  const links = edges
    .filter((e) => e.drawn && ids.has(e.source) && ids.has(e.target))
    .map((e) => ({ source: e.source, target: e.target }));
  const adjacency = hasPrevious ? buildAdjacency(edges) : undefined;
  const seeds = nodes.map((node, index) => {
    const saved = previous?.get(node.id);
    if (saved) return { ...node, x: saved.x, y: saved.y, fx: saved.x as number | undefined, fy: saved.y as number | undefined };
    let sumX = 0;
    let sumY = 0;
    let neighborCount = 0;
    const adjacent = adjacency?.get(node.id);
    if (adjacent && previous) {
      for (const peerId of adjacent) {
        const point = previous.get(peerId);
        if (point) {
          sumX += point.x;
          sumY += point.y;
          neighborCount++;
        }
      }
    }
    const angle = (hash(node.id) / 4294967296) * Math.PI * 2;
    const distance = neighborCount ? 12 : 12 * Math.sqrt(index + 1);
    return {
      ...node,
      x: (neighborCount ? sumX / neighborCount : 0) + Math.cos(angle) * distance,
      y: (neighborCount ? sumY / neighborCount : 0) + Math.sin(angle) * distance,
      fx: undefined as number | undefined,
      fy: undefined as number | undefined,
    };
  });
  if (seeds.some((n) => n.fx === undefined)) {
    const simulation = forceSimulation(seeds)
      .stop()
      .randomSource(() => 0.5)
      // Names push only on names within MAX_PUSH. Unbounded, every name pushes on all the others: a
      // large drawing's rim thins out and names without links sit in a ring about half as far out again
      // as most linked names, so Fit frames mostly empty space around a small knot of lines.
      .force("charge", forceManyBody().strength(-60).distanceMax(MAX_PUSH))
      .force("link", forceLink(links).id((n) => (n as LayoutNodeInput).id).distance(40))
      .force("collide", forceCollide<(typeof seeds)[number]>((n) => n.radius + 4))
      .force("center", hasPrevious ? null : forceCenter(0, 0))
      // Weak gravity keeps nodes without links (for example a new principle) at the cluster's edge
      // instead of letting charge push them far away, which shrinks Fit and exports.
      .force("gravityX", forceX(0).strength(0.06))
      .force("gravityY", forceY(0).strength(0.06));
    for (let tick = 0; tick < (hasPrevious ? 60 : 300) && simulation.alpha() > simulation.alphaMin(); tick++) {
      simulation.tick();
    }
    simulation.stop();
  }
  const positions = new Map(previous ?? undefined);
  for (const seed of seeds) {
    positions.set(seed.id, { x: seed.x, y: seed.y });
  }
  return positions;
}
