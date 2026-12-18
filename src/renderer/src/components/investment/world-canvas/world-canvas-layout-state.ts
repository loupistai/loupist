import {
  computePresetLayout,
  type WorldLayoutPositions,
  type WorldLayoutRequest
} from './world-canvas-layout-protocol'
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
    (previous.camera || previous.aspect === aspect) &&
    nodes.some(({ id }) => previous.positions[id])
  ) {
    const positions: WorldLayoutPositions = {}
    for (const { id } of nodes) {
      if (previous.positions[id]) {
        positions[id] = previous.positions[id]
      }
    }

    // Anchor additions near an existing neighbor without moving settled or hand-placed nodes.
    const occupied = Object.values(positions)
    const newNodes = nodes.filter(({ id }) => !positions[id])
    for (const { id } of newNodes) {
      const link = edges.find(
        ({ from, to }) => (from === id && positions[to]) || (to === id && positions[from])
      )
      const anchor = link ? positions[link.from === id ? link.to : link.from] : { x: 0, y: 0 }
      const gap = nodes.length <= 16 ? 200 : 144
      for (let i = 1; ; i++) {
        const angle = i * Math.PI * (3 - Math.sqrt(5))
        const radius = gap * Math.sqrt(i)
        const x = anchor.x + 1.25 * radius * Math.cos(angle)
        const y = anchor.y + radius * Math.sin(angle)
        if (!occupied.some((point) => (x - point.x) ** 2 + (y - point.y) ** 2 < gap ** 2)) {
          positions[id] = { x, y }
          occupied.push(positions[id])
          break
        }
      }
    }
    return { ...previous, inputs, positions }
  }
  return { inputs, aspect, positions: computePresetLayout(nodes, edges, algorithm), settled: false }
}
