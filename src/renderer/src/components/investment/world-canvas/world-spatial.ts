import type { WorldEdge, WorldNode } from '../../../../../shared/loupist/world-query'
import type { WorldLayoutPositions } from './world-canvas-layout-protocol'
import {
  edgeControlPoint,
  measureWorldCard,
  nodeHitRadius,
  type WorldCardSize
} from './world-canvas-viewport'
export type Bounds = { x: number; y: number; w: number; h: number }
export class SpatialGrid<T> {
  private cells = new Map<string, T[]>()
  private wide: T[] = []
  readonly items: T[] = []
  constructor(private size: number) {}
  private visit(box: Bounds, visit: (key: string) => boolean | void) {
    const x = Math.floor(box.x / this.size),
      y = Math.floor(box.y / this.size)
    const endX = Math.floor((box.x + box.w) / this.size),
      endY = Math.floor((box.y + box.h) / this.size)
    if (
      !Number.isSafeInteger(x) ||
      !Number.isSafeInteger(y) ||
      !Number.isSafeInteger(endX) ||
      !Number.isSafeInteger(endY) ||
      (endX - x + 1) * (endY - y + 1) > 128
    ) {
      return false
    }
    for (let i = x; i <= endX; i++) {
      for (let j = y; j <= endY; j++) {
        if (visit(`${i},${j}`)) {
          return true
        }
      }
    }
    return true
  }
  add(value: T, box: Bounds) {
    this.items.push(value)
    if (
      !this.visit(box, (key) => {
        const cell = this.cells.get(key)
        if (cell) {
          cell.push(value)
        } else {
          this.cells.set(key, [value])
        }
      })
    ) {
      this.wide.push(value)
    }
  }
  find(box: Bounds, matches: (value: T) => boolean): T | undefined {
    let found: T | undefined
    const indexed = this.visit(box, (key) => {
      found = this.cells.get(key)?.find(matches)
      return found !== undefined
    })
    return found ?? (indexed ? this.wide : this.items).find(matches)
  }
  query(box: Bounds) {
    const results = new Set(this.wide)
    return this.visit(box, (key) => {
      for (const value of this.cells.get(key) ?? []) {
        results.add(value)
      }
    })
      ? [...results]
      : this.items
  }
}

export function indexNodes(
  nodes: readonly WorldNode[],
  positions: WorldLayoutPositions,
  sizes: ReadonlyMap<string, WorldCardSize>
) {
  const grid = new SpatialGrid<WorldNode>(128)
  for (const node of nodes) {
    const pos = positions[node.id]
    if (pos) {
      const r = nodeHitRadius(sizes.get(node.id) ?? measureWorldCard(node))
      grid.add(node, { x: pos.x - r, y: pos.y - r, w: r * 2, h: r * 2 })
    }
  }
  return grid
}

export function indexEdges(
  edges: WorldEdge[],
  positions: WorldLayoutPositions,
  curveOffsets: ReadonlyMap<string, number>
) {
  const grid = new SpatialGrid<WorldEdge>(256)
  for (const edge of edges) {
    const a = positions[edge.from],
      b = positions[edge.to]
    if (!a || !b) {
      continue
    }
    const c = edgeControlPoint(a, b, curveOffsets.get(edge.id) ?? 0)
    const x = Math.min(a.x, b.x, c.x) - 48,
      y = Math.min(a.y, b.y, c.y) - 48
    grid.add(edge, {
      x,
      y,
      w: Math.max(a.x, b.x, c.x) - x + 48,
      h: Math.max(a.y, b.y, c.y) - y + 48
    })
  }
  return grid
}
