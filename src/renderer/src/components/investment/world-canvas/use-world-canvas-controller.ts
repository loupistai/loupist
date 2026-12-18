import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Translate } from '@/i18n/use-translate'
import type { WorldPage } from '../../../../../shared/loupist/world-query'
import { WorldCanvasLayoutClient } from './world-canvas-layout-client'
import { chooseLayoutAlgorithm } from './world-canvas-layout-protocol'
import { nextWorldLayout } from './world-canvas-layout-state'
import { worldNodeRoles } from './world-canvas-roles'
import { drawWorldCanvas, type WorldLabelHit } from './world-canvas-renderer'
import { readWorldCanvasTheme, type WorldCanvasTheme } from './world-canvas-theme'
import {
  computeEdgeCurveOffsets,
  fitCameraToNodes,
  measureWorldCard,
  type WorldCamera
} from './world-canvas-viewport'
import type { WorldSelection } from './world-explorer-state'

export function useWorldCanvasController(args: {
  containerRef: React.RefObject<HTMLDivElement | null>
  canvasRef: React.RefObject<HTMLCanvasElement | null>
  page: WorldPage
  view: string
  mode: 'search' | 'neighborhood' | 'ppr' | 'paths' | 'compare'
  displayLabels: ReadonlyMap<string, string>
  selection: WorldSelection | null
  hovered: WorldSelection | null
  t: Translate
}) {
  const { containerRef, canvasRef, page, view, mode, displayLabels, selection, hovered, t } = args
  const layoutClientRef = useRef<WorldCanvasLayoutClient | null>(null)
  const labelHits = useRef<WorldLabelHit[]>([])
  const roles = useMemo(() => worldNodeRoles(page), [page])
  const rafRef = useRef<number | null>(null)

  const [viewport, setViewport] = useState({ width: 760, height: 480, dpr: 1 })
  const [theme, setTheme] = useState<WorldCanvasTheme | null>(null)
  const cardSizes = useMemo(() => {
    const map = new Map<string, ReturnType<typeof measureWorldCard>>()
    for (const node of page.nodes) {
      map.set(node.id, measureWorldCard(node))
    }
    return map
  }, [page.nodes])

  const layoutInputs = useMemo(() => {
    const nodes = page.nodes.map((node) => {
      const size = cardSizes.get(node.id) ?? measureWorldCard(node)
      return {
        id: node.id,
        kind: node.kind,
        width: size.width,
        height: size.height,
        weight: node.evidenceCount + 1,
        communityId: node.communityId
      }
    })
    const edges = page.edges.map((edge) => ({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      weight: edge.evidenceCount + 1
    }))
    const algorithm = chooseLayoutAlgorithm(mode, nodes, edges)
    return { algorithm, nodes, edges, view }
  }, [cardSizes, mode, page.edges, page.nodes, view])

  const aspect = Math.max(0.25, Math.round((4 * viewport.width) / viewport.height) / 4)
  const [layout, setLayout] = useState(() => nextWorldLayout(layoutInputs, aspect))
  if (layout.inputs !== layoutInputs || (!layout.camera && layout.aspect !== aspect)) {
    setLayout(nextWorldLayout(layoutInputs, aspect, layout))
  }
  const { positions } = layout
  const curveOffsets = useMemo(() => computeEdgeCurveOffsets(page.edges), [page.edges])
  const fitCamera = useMemo(
    () => fitCameraToNodes(page.nodes, positions, cardSizes, viewport.width, viewport.height),
    [cardSizes, page.nodes, positions, viewport.height, viewport.width]
  )
  const camera = layout.camera ?? fitCamera

  useEffect(() => {
    const client = new WorldCanvasLayoutClient()
    layoutClientRef.current = client
    return () => {
      client.dispose()
      layoutClientRef.current = null
    }
  }, [])

  useEffect(() => {
    const client = layoutClientRef.current
    if (!client || layout.settled) {
      return
    }
    let active = true
    void client
      .compute(layoutInputs.algorithm, layoutInputs.nodes, layoutInputs.edges, aspect)
      .then((result) => {
        if (!active || result.status !== 'ready') {
          return
        }
        setLayout((current) =>
          current.inputs === layoutInputs && !current.settled && current.aspect === aspect
            ? { ...current, positions: result.positions, settled: true }
            : current
        )
      })
    return () => {
      active = false
    }
  }, [aspect, layoutInputs, layout.settled])

  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) {
      return
    }
    const syncMetrics = () => {
      const width = Math.max(1, canvas.clientWidth)
      const height = Math.max(1, canvas.clientHeight)
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      if (width > 1 && height > 1) {
        setViewport({ width, height, dpr })
      }
      setTheme(readWorldCanvasTheme(container))
    }
    syncMetrics()
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncMetrics) : null
    resizeObserver?.observe(canvas)
    const mutationObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => setTheme(readWorldCanvasTheme(container)))
        : null
    mutationObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    })
    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [canvasRef, containerRef])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !theme) {
      return
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      // Resizing clears the bitmap. Resize and paint together in the same frame.
      const width = Math.round(viewport.width * viewport.dpr)
      const height = Math.round(viewport.height * viewport.dpr)
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }
      labelHits.current = drawWorldCanvas(ctx, {
        roles,
        width: viewport.width,
        height: viewport.height,
        dpr: viewport.dpr,
        camera,
        theme,
        nodes: page.nodes,
        edges: page.edges,
        displayLabels,
        positions,
        sizes: cardSizes,
        curveOffsets,
        selectedItem: selection,
        hoveredItem: hovered,
        t
      })
    })
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [
    camera,
    canvasRef,
    cardSizes,
    curveOffsets,
    displayLabels,
    hovered,
    page.edges,
    page.nodes,
    positions,
    roles,
    selection,
    t,
    theme,
    viewport.dpr,
    viewport.height,
    viewport.width
  ])

  const applyCamera = useCallback((next: WorldCamera) => {
    setLayout((current) => ({ ...current, camera: next, settled: true }))
  }, [])

  const moveNode = useCallback((nodeId: string, x: number, y: number) => {
    setLayout((current) => ({
      ...current,
      settled: true,
      positions: { ...current.positions, [nodeId]: { x, y } }
    }))
  }, [])

  return {
    viewport,
    labelHits,
    roles,
    cardSizes,
    positions,
    curveOffsets,
    camera,
    fitCamera,
    applyCamera,
    moveNode
  }
}
