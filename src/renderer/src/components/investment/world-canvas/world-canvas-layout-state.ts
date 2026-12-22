import {
  computePresetLayout,
  type WorldLayoutPositions,
  type WorldLayoutRequest
} from './world-canvas-layout-protocol'
import { SpatialGrid } from './world-spatial'
import type { WorldCamera } from './world-canvas-viewport'

type Inputs = Omit<WorldLayoutRequest, 'aspect' | 'token'> & { view: string }
export type WorldLayoutState = {
  inputs: Inputs
  aspect: number
  positions: WorldLayoutPositions
  camera?: WorldCamera
  settled: boolean
}

export function nextWorldLayout(
  inputs: Inputs,
  aspect: number,
  previous?: WorldLayoutState
): WorldLayoutState {
  const { view, nodes, edges, algorithm } = inputs
  if (
    previous?.settled &&
    previous.inputs.view === view &&
    nodes.some(({ id }) => previous.positions[id])
  ) {
    const positions: WorldLayoutPositions = {}
    for (const { id } of nodes) {
      if (previous.positions[id]) {
        positions[id] = previous.positions[id]
      }
    }

    // Anchor additions near an existing neighbor without moving settled or hand-placed nodes.
    const gap = nodes.length <= 16 ? 200 : 144
    const occupied = new SpatialGrid<{ x: number; y: number }>(gap)
    let right = 0
    const remember = (point: { x: number; y: number }) => {
      occupied.add(point, { ...point, w: 0, h: 0 })
      right = Math.max(right, point.x)
    }
    Object.values(positions).forEach(remember)
    const neighbors = new Map<string, string[]>()
    for (const { from, to } of edges) {
      for (const [id, other] of [
        [from, to],
        [to, from]
      ]) {
        const adjacent = neighbors.get(id) ?? []
        adjacent.push(other)
        neighbors.set(id, adjacent)
      }
    }
    const newNodes = nodes.filter(({ id }) => !positions[id])
    for (const { id } of newNodes) {
      const near = neighbors.get(id)?.find((other) => positions[other])
      const anchor = near ? positions[near] : { x: 0, y: 0 }
      for (let i = 1; i <= 256; i++) {
        const angle = i * Math.PI * (3 - Math.sqrt(5))
        const radius = gap * Math.sqrt(i)
        const x = anchor.x + 1.25 * radius * Math.cos(angle)
        const y = anchor.y + radius * Math.sin(angle)
        if (
          !occupied
            .query({ x: x - gap, y: y - gap, w: 2 * gap, h: 2 * gap })
            .some((point) => (x - point.x) ** 2 + (y - point.y) ** 2 < gap ** 2)
        ) {
          positions[id] = { x, y }
          break
        }
      }
      positions[id] ??= { x: right + gap, y: anchor.y }
      remember(positions[id])
    }
    return { ...previous, inputs, aspect, positions }
  }
  return { inputs, aspect, positions: computePresetLayout(nodes, edges, algorithm), settled: false }
}
