import { nextWorldLayout } from './world-canvas-layout-state'
import { describe, expect, it, vi } from 'vitest'
import { computeWorldLayout } from './world-canvas-layout-engine'
import {
  chooseLayoutAlgorithm,
  type WorldLayoutEdgeInput,
  type WorldLayoutNodeInput,
  type WorldLayoutRequest,
  type WorldLayoutResponse
} from './world-canvas-layout-protocol'
import { WorldCanvasLayoutClient, type LayoutWorkerLike } from './world-canvas-layout-client'

function makeDenseClusterGraph(count = 16): {
  nodes: WorldLayoutNodeInput[]
  edges: WorldLayoutEdgeInput[]
} {
  const nodes: WorldLayoutNodeInput[] = Array.from({ length: count }, (_, i) => ({
    id: `n-${i}`,
    kind: i % 5 === 0 ? 'supernode' : 'entity',
    width: i % 5 === 0 ? 260 : 216,
    height: i % 5 === 0 ? 96 : 74,
    weight: count - i,
    communityId: `c-${i % 3}`
  }))
  const edges: WorldLayoutEdgeInput[] = []
  for (let i = 0; i < count - 1; i += 1) {
    edges.push({ id: `e-${i}`, from: `n-${i}`, to: `n-${i + 1}`, weight: 2 })
    if (i + 3 < count) {
      edges.push({ id: `ex-${i}`, from: `n-${i}`, to: `n-${i + 3}`, weight: 1 })
    }
  }
  return { nodes, edges }
}

describe('world-canvas layout engine & worker client', () => {
  it('computes deterministic non-overlapping ForceAtlas2 and Dagre layouts', () => {
    const { nodes, edges } = makeDenseClusterGraph(18)

    expect(chooseLayoutAlgorithm('paths', nodes, edges)).toBe('dagre')
    expect(chooseLayoutAlgorithm('compare', nodes, edges)).toBe('dagre')
    expect(chooseLayoutAlgorithm('neighborhood', nodes, edges)).toBe('forceatlas2')
    expect(chooseLayoutAlgorithm('neighborhood', nodes.slice(0, 6), [])).toBe('forceatlas2')
    expect(chooseLayoutAlgorithm('ppr', nodes.slice(0, 4), [])).toBe('forceatlas2')

    const faFirst = computeWorldLayout({ token: 1, algorithm: 'forceatlas2', nodes, edges })
    const faSecond = computeWorldLayout({ token: 2, algorithm: 'forceatlas2', nodes, edges })
    expect(faFirst).toEqual(faSecond)

    // Verify finite coordinates and zero AABB overlaps between any pair of cards.
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i]
      const posA = faFirst[a.id]
      expect(Number.isFinite(posA.x)).toBe(true)
      expect(Number.isFinite(posA.y)).toBe(true)
      for (let j = i + 1; j < nodes.length; j += 1) {
        const b = nodes[j]
        const posB = faFirst[b.id]
        const overlapX = (a.width + b.width) / 2 - Math.abs(posA.x - posB.x)
        const overlapY = (a.height + b.height) / 2 - Math.abs(posA.y - posB.y)
        expect(overlapX > 0 && overlapY > 0).toBe(false)
      }
    }

    const dagrePos = computeWorldLayout({ token: 3, algorithm: 'dagre', nodes, edges })
    for (const node of nodes) {
      expect(Number.isFinite(dagrePos[node.id].x)).toBe(true)
      expect(Number.isFinite(dagrePos[node.id].y)).toBe(true)
    }
  })

  it('keeps disconnected components and isolated nodes separated within a compact extent', () => {
    const nodes: WorldLayoutNodeInput[] = Array.from({ length: 83 }, (_, i) => ({
      id: String(i),
      kind: 'entity',
      width: 36,
      height: 36,
      weight: 1,
      communityId: ''
    }))
    const edges = Array.from({ length: 53 }, (_, i) => ({
      id: String(i),
      from: String(i % 10),
      to: String(i + 10),
      weight: 1
    }))
    for (const aspect of [0.6, 1.5]) {
      const positions = computeWorldLayout({
        token: 1,
        algorithm: 'forceatlas2',
        nodes,
        edges,
        aspect
      })
      const points = Object.values(positions)
      expect(points).toHaveLength(83)
      const span = Math.max(
        ...points.map(({ x, y }) => Math.max(Math.abs(x) / aspect, Math.abs(y)))
      )
      expect(span).toBeLessThan(1000)
      const distances = points.flatMap((a, i) =>
        points.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y))
      )
      expect(Math.min(...distances)).toBeGreaterThan(36)
    }
  })

  it('cancels stale tokens, uses LRU cache, and falls back on worker errors', async () => {
    const posted: WorldLayoutRequest[] = []
    const terminate = vi.fn()
    const fakeWorker: LayoutWorkerLike = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage: (req) => {
        posted.push(req)
      },
      terminate
    }
    const client = new WorldCanvasLayoutClient({ createWorker: () => fakeWorker })
    const { nodes, edges } = makeDenseClusterGraph(6)

    // First request starts; second request immediately supersedes it before reply arrives.
    const firstPromise = client.compute('forceatlas2', nodes, edges)
    const secondNodes = nodes.slice(0, 4)
    const secondEdges = edges.filter(
      (e) => Number(e.from.slice(2)) < 4 && Number(e.to.slice(2)) < 4
    )
    const secondPromise = client.compute('forceatlas2', secondNodes, secondEdges)

    expect(await firstPromise).toEqual({ status: 'cancelled' })
    expect(posted).toHaveLength(2)

    // Deliver late stale response for token 1: must be ignored; token 2 remains pending until token 2 answers.
    const staleReply: WorldLayoutResponse = {
      token: posted[0].token,
      ok: true,
      positions: { 'n-0': { x: 999, y: 999 } },
      algorithm: 'forceatlas2',
      elapsedMs: 1
    }
    fakeWorker.onmessage?.(new MessageEvent('message', { data: staleReply }))

    const expectedSecond = computeWorldLayout(posted[1])
    fakeWorker.onmessage?.(
      new MessageEvent('message', {
        data: {
          token: posted[1].token,
          ok: true,
          positions: expectedSecond,
          algorithm: 'forceatlas2',
          elapsedMs: 2
        } satisfies WorldLayoutResponse
      })
    )
    const secondResult = await secondPromise
    expect(secondResult).toEqual({ status: 'ready', positions: expectedSecond, fromCache: false })

    // Re-running identical topology returns synchronously from LRU cache without posting to worker.
    const cachedResult = await client.compute('forceatlas2', secondNodes, secondEdges)
    expect(cachedResult).toEqual({ status: 'ready', positions: expectedSecond, fromCache: true })
    expect(posted).toHaveLength(2)

    // Worker failure falls back cleanly to deterministic preset layout instead of hanging.
    const thirdNodes = nodes.slice(0, 5)
    const thirdPromise = client.compute('dagre', thirdNodes, [])
    const workerError = Object.assign(new Event('error'), {
      colno: 0,
      error: null,
      filename: '',
      lineno: 0,
      message: 'worker error'
    }) satisfies ErrorEvent
    fakeWorker.onerror?.(workerError)
    const thirdResult = await thirdPromise
    expect(thirdResult.status).toBe('ready')
    if (thirdResult.status === 'ready') {
      expect(Object.keys(thirdResult.positions)).toHaveLength(5)
    }

    client.dispose()
    expect(terminate).toHaveBeenCalledTimes(1)
  })
})

it('anchors additions to the settled graph without losing manual placement or camera', () => {
  const { nodes, edges } = makeDenseClusterGraph(3)
  const inputs = { algorithm: 'forceatlas2' as const, nodes, edges, view: 'all' }
  const previous = {
    ...nextWorldLayout(inputs, 1.5),
    settled: true,
    camera: { x: -16, y: 34, zoom: 1.75 },
    positions: { 'n-0': { x: 21, y: 306 }, 'n-1': { x: 42, y: 39 }, 'n-2': { x: 450, y: 0 } }
  }
  const next = nextWorldLayout(
    {
      ...inputs,
      nodes: [{ ...nodes[1], id: 'new' }, { ...nodes[1], weight: 50 }, nodes[0]],
      edges: [{ id: 'link', from: 'new', to: 'n-1', weight: 1 }]
    },
    1,
    previous
  )
  expect(next.positions['n-0']).toEqual({ x: 21, y: 306 })
  expect(next.positions['n-1']).toEqual({ x: 42, y: 39 })
  expect(next.positions['n-2']).toBeUndefined()
  expect(Math.hypot(next.positions.new.x - 42, next.positions.new.y - 39)).toBeGreaterThanOrEqual(
    200
  )
  expect(next.camera).toEqual({ x: -16, y: 34, zoom: 1.75 })
  expect(nextWorldLayout({ ...inputs, view: 'detail' }, 1, next).camera).toBeUndefined()
})
