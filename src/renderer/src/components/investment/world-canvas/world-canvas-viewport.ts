import type { WorldEdge, WorldNode } from '../../../../../shared/loupist/world-query'
import type { WorldLayoutPositions } from './world-canvas-layout-protocol'

export type WorldCamera = { x: number; y: number; zoom: number }
export type WorldCardSize = { width: number; height: number; radius?: number }
export type WorldLod = {
  showAllEdgeLabels: boolean
}

export const COMPACT_WORLD_ZOOM = 0.65
export const MAX_WORLD_ZOOM = 2.5

export function nodeOrbRadius(size: WorldCardSize): number {
  return size.radius ?? Math.min(size.width, size.height) / 2
}

/** Computes degree-scaled orb bounding boxes for layout, rim clipping, and hit-testing. */
export function measureWorldCard(
  node: WorldNode,
  _displayLabel?: string,
  degree = node.kind === 'entity' ? node.degree : 0
): WorldCardSize {
  if (node.kind === 'supernode') {
    const radius = Math.round(
      Math.min(42, Math.max(28, 25 + Math.sqrt(Math.max(1, node.memberCount)) * 3.1))
    )
    return { width: radius * 2, height: radius * 2, radius }
  }
  const radius = Math.round(Math.min(32, 14 + Math.sqrt(degree) * 4))
  return { width: radius * 2, height: radius * 2, radius }
}

export function screenToWorld(
  sx: number,
  sy: number,
  camera: WorldCamera,
  width: number,
  height: number
): { x: number; y: number } {
  return {
    x: (sx - width / 2) / camera.zoom + camera.x,
    y: (sy - height / 2) / camera.zoom + camera.y
  }
}

export function worldToScreen(
  wx: number,
  wy: number,
  camera: WorldCamera,
  width: number,
  height: number
): { x: number; y: number } {
  return {
    x: (wx - camera.x) * camera.zoom + width / 2,
    y: (wy - camera.y) * camera.zoom + height / 2
  }
}

/** Fits all orbs and their floating labels inside the viewport with comfortable outer padding. */
export function fitCameraToNodes(
  nodes: readonly WorldNode[],
  positions: WorldLayoutPositions,
  sizes: ReadonlyMap<string, WorldCardSize>,
  width: number,
  height: number,
  padding = 36
): WorldCamera {
  if (nodes.length === 0 || width <= 0 || height <= 0) {
    return { x: 0, y: 0, zoom: 1 }
  }
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const node of nodes) {
    const pos = positions[node.id]
    if (!pos) {
      continue
    }
    const size = sizes.get(node.id) ?? measureWorldCard(node)
    const r = nodeOrbRadius(size)
    minX = Math.min(minX, pos.x - r)
    maxX = Math.max(maxX, pos.x + r)
    minY = Math.min(minY, pos.y - r)
    maxY = Math.max(maxY, pos.y + r)
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, zoom: 1 }
  }
  const spanX = Math.max(1, maxX - minX)
  const spanY = Math.max(1, maxY - minY)
  const availW = Math.max(width / 2, width - padding * 2)
  const availH = Math.max(height / 2, height - padding * 2)
  // Fit can go below the normal zoom floor for long paths or widely dragged nodes.
  const zoom = Math.min(availW / spanX, availH / spanY, 1.45)
  return {
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    zoom
  }
}

/** Zooms camera around a pointer coordinate without jumping. */
export function zoomAtPoint(
  camera: WorldCamera,
  factor: number,
  pointerX: number,
  pointerY: number,
  width: number,
  height: number,
  fit: WorldCamera
): WorldCamera {
  // Preserve readable labels unless fitting every node requires a smaller scale.
  const floor = Math.min(COMPACT_WORLD_ZOOM, fit.zoom)
  const nextZoom = Math.min(MAX_WORLD_ZOOM, camera.zoom * factor)
  if (nextZoom <= floor) {
    return { ...fit, zoom: floor }
  }
  if (nextZoom === camera.zoom) {
    return camera
  }
  const worldBefore = screenToWorld(pointerX, pointerY, camera, width, height)
  return {
    x: worldBefore.x - (pointerX - width / 2) / nextZoom,
    y: worldBefore.y - (pointerY - height / 2) / nextZoom,
    zoom: nextZoom
  }
}

export function computeWorldLod(zoom: number, edgeCount = 0): WorldLod {
  return {
    showAllEdgeLabels: zoom >= 0.6 && (edgeCount <= 35 || zoom >= 0.9)
  }
}

/** Gives single edges a gentle organic arc and fans out parallel/bidirectional links cleanly. */
export function computeEdgeCurveOffsets(edges: readonly WorldEdge[]): Map<string, number> {
  const groups = new Map<string, WorldEdge[]>()
  for (const edge of edges) {
    const pairKey = edge.from < edge.to ? `${edge.from}\0${edge.to}` : `${edge.to}\0${edge.from}`
    const bucket = groups.get(pairKey) ?? []
    bucket.push(edge)
    groups.set(pairKey, bucket)
  }
  const offsets = new Map<string, number>()
  for (const bucket of groups.values()) {
    if (bucket.length === 1) {
      offsets.set(bucket[0].id, 14)
      continue
    }
    const step = Math.min(52, 140 / (bucket.length - 1))
    for (let i = 0; i < bucket.length; i += 1) {
      const edge = bucket[i]
      const raw = (i - (bucket.length - 1) / 2) * step
      const direction = edge.from <= edge.to ? 1 : -1
      offsets.set(edge.id, raw * direction)
    }
  }
  return offsets
}

export function edgeControlPoint(
  from: { x: number; y: number },
  to: { x: number; y: number },
  curveOffset: number
): { x: number; y: number } {
  const mx = (from.x + to.x) / 2
  const my = (from.y + to.y) / 2
  if (curveOffset === 0) {
    return { x: mx, y: my }
  }
  const dx = to.x - from.x
  const dy = to.y - from.y
  const len = Math.hypot(dx, dy) || 1
  return {
    x: mx + (-dy / len) * curveOffset,
    y: my + (dx / len) * curveOffset
  }
}

/** Clips a ray from orb center `(cx, cy)` toward `(targetX, targetY)` cleanly at the orb rim. */
export function clipLineToCardRect(
  cx: number,
  cy: number,
  width: number,
  height: number,
  targetX: number,
  targetY: number
): { x: number; y: number } {
  const dx = targetX - cx
  const dy = targetY - cy
  const len = Math.hypot(dx, dy)
  if (len === 0) {
    return { x: cx, y: cy }
  }
  if (Math.abs(width - height) <= 1) {
    const radius = Math.min(len, Math.min(width, height) / 2 + 4)
    return { x: cx + (dx / len) * radius, y: cy + (dy / len) * radius }
  }
  const hw = width / 2
  const hh = height / 2
  const tx = dx === 0 ? Infinity : hw / Math.abs(dx)
  const ty = dy === 0 ? Infinity : hh / Math.abs(dy)
  const t = Math.min(tx, ty, 1)
  return { x: cx + dx * t, y: cy + dy * t }
}

export function nodeHitRadius(size: WorldCardSize) {
  return nodeOrbRadius(size) + 7
}

export function hitTestWorldNode(
  wx: number,
  wy: number,
  nodes: readonly WorldNode[],
  positions: WorldLayoutPositions,
  sizes: ReadonlyMap<string, WorldCardSize>
): WorldNode | null {
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i]
    const pos = positions[node.id]
    if (!pos) {
      continue
    }
    const size = sizes.get(node.id) ?? measureWorldCard(node)
    if (Math.hypot(wx - pos.x, wy - pos.y) <= nodeHitRadius(size)) {
      return node
    }
  }
  return null
}

export function hitTestWorldEdge(
  wx: number,
  wy: number,
  edges: readonly WorldEdge[],
  positions: WorldLayoutPositions,
  sizes: ReadonlyMap<string, WorldCardSize>,
  curveOffsets: ReadonlyMap<string, number>,
  toleranceWorld: number
): WorldEdge | null {
  let best: WorldEdge | null = null
  let bestDistSq = toleranceWorld * toleranceWorld
  for (const edge of edges) {
    const fromPos = positions[edge.from]
    const toPos = positions[edge.to]
    if (!fromPos || !toPos) {
      continue
    }
    const fromSize = sizes.get(edge.from) ?? { width: 32, height: 32, radius: 16 }
    const toSize = sizes.get(edge.to) ?? { width: 32, height: 32, radius: 16 }
    const ctrl = edgeControlPoint(fromPos, toPos, curveOffsets.get(edge.id) ?? 0)
    const start = clipLineToCardRect(
      fromPos.x,
      fromPos.y,
      fromSize.width,
      fromSize.height,
      ctrl.x,
      ctrl.y
    )
    const end = clipLineToCardRect(toPos.x, toPos.y, toSize.width, toSize.height, ctrl.x, ctrl.y)
    for (let s = 0; s < 10; s += 1) {
      const t0 = s / 10
      const t1 = (s + 1) / 10
      const p0 = quadPoint(start, ctrl, end, t0)
      const p1 = quadPoint(start, ctrl, end, t1)
      const dSq = pointToSegmentDistSq(wx, wy, p0.x, p0.y, p1.x, p1.y)
      if (dSq < bestDistSq) {
        bestDistSq = dSq
        best = edge
      }
    }
  }
  return best
}

export function quadPoint(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  t: number
): { x: number; y: number } {
  const mt = 1 - t
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y
  }
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) {
    return (px - x1) ** 2 + (py - y1) ** 2
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq))
  return (px - (x1 + t * dx)) ** 2 + (py - (y1 + t * dy)) ** 2
}
