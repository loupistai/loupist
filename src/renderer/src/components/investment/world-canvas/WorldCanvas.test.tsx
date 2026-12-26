// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorldPage } from '../../../../../shared/loupist/world-query'
import { WorldCanvas } from './WorldCanvas'
import { chooseLayoutAlgorithm, computePresetLayout } from './world-canvas-layout-protocol'
import { fitCameraToNodes, measureWorldCard, worldToScreen } from './world-canvas-viewport'

const N_NVDA = '1'.repeat(64)
const N_SK = '2'.repeat(64)
const C_AI = `c-${'9'.repeat(64)}`

function makeTwoNodePage(): WorldPage {
  return {
    generation: 4,
    entityCount: 2,
    cursor: null,
    truncated: false,
    collapsed: false,
    restrictedRefs: [],
    hits: [],
    nodes: [
      {
        id: N_NVDA,
        kind: 'entity',
        label: 'NVIDIA',
        communityId: C_AI,
        degree: 1,
        contestedCount: 0,
        evidenceCount: 2,
        authorityRanks: [50],
        originTaintJson: ['clean'],
        citations: []
      },
      {
        id: N_SK,
        kind: 'entity',
        label: 'SK Hynix',
        communityId: C_AI,
        degree: 1,
        contestedCount: 0,
        evidenceCount: 1,
        authorityRanks: [40],
        originTaintJson: ['clean'],
        citations: []
      }
    ],
    edges: [
      {
        id: 'e-hbm',
        kind: 'relation',
        from: N_NVDA,
        to: N_SK,
        label: 'sources_hbm_from',
        contestedCount: 0,
        evidenceCount: 1,
        authorityRanks: [50],
        originTaintJson: ['clean'],
        citations: []
      }
    ],
    sharedNeighbors: [],
    sharedRelations: [],
    alignedMetrics: []
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function setupWorldCanvas() {
  const page = makeTwoNodePage()
  const displayLabels = new Map(page.nodes.map((node) => [node.id, node.label]))
  const cardSizes = new Map(
    page.nodes.map((node) => [node.id, measureWorldCard(node, node.label, 1)])
  )
  const layoutNodes = page.nodes.map((node) => {
    const size = cardSizes.get(node.id)!
    return {
      id: node.id,
      kind: node.kind,
      width: size.width,
      height: size.height,
      weight: node.evidenceCount + 1,
      communityId: node.communityId
    }
  })
  const layoutEdges = page.edges.map((edge) => ({
    id: edge.id,
    from: edge.from,
    to: edge.to,
    weight: edge.evidenceCount + 1
  }))
  const preset = computePresetLayout(
    layoutNodes,
    layoutEdges,
    chooseLayoutAlgorithm('search', layoutNodes, layoutEdges)
  )
  const initialCamera = fitCameraToNodes(page.nodes, preset, cardSizes, 760, 480)
  const nvdaScreen = worldToScreen(preset[N_NVDA].x, preset[N_NVDA].y, initialCamera, 760, 480)

  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(760)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 760,
    bottom: 480,
    width: 760,
    height: 480,
    toJSON: () => ({})
  })

  const onSelect = vi.fn()
  const rendered = render(
    <WorldCanvas
      page={page}
      mode="search"
      displayLabels={displayLabels}
      selection={null}
      hasCommunity={false}
      onSelect={onSelect}
      onDrillDownCommunity={vi.fn()}
      onFocusEntity={vi.fn()}
      onExitCommunity={vi.fn()}
    />
  )
  const canvas = rendered.container.querySelector('canvas')
  if (!canvas) {
    throw new Error('Missing canvas element')
  }
  Object.defineProperty(canvas, 'setPointerCapture', { configurable: true, value: vi.fn() })
  Object.defineProperty(canvas, 'hasPointerCapture', { configurable: true, value: () => true })
  Object.defineProperty(canvas, 'releasePointerCapture', { configurable: true, value: vi.fn() })

  return {
    canvas,
    onSelect,
    nvdaScreen,
    initialZoomPct: Math.round(initialCamera.zoom * 100)
  }
}

describe('WorldCanvas drag lifecycle and fit bounds', () => {
  it('clears drag state on pointerCancel and lostPointerCapture without selecting', () => {
    const { canvas, onSelect, nvdaScreen, initialZoomPct } = setupWorldCanvas()

    fireEvent.pointerDown(canvas, {
      button: 0,
      pointerId: 7,
      clientX: nvdaScreen.x,
      clientY: nvdaScreen.y
    })
    fireEvent.pointerCancel(canvas, { pointerId: 7 })
    fireEvent.pointerMove(canvas, {
      pointerId: 7,
      clientX: nvdaScreen.x + 1200,
      clientY: nvdaScreen.y + 800
    })
    fireEvent.pointerUp(canvas, {
      pointerId: 7,
      clientX: nvdaScreen.x + 1200,
      clientY: nvdaScreen.y + 800
    })

    fireEvent.click(screen.getByRole('button', { name: 'Fit graph to view' }))
    expect(screen.getByText(`${initialZoomPct}%`)).toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()

    // Active drag stopped by lostPointerCapture must not move further on subsequent pointerMove.
    fireEvent.pointerDown(canvas, {
      button: 0,
      pointerId: 9,
      clientX: nvdaScreen.x,
      clientY: nvdaScreen.y
    })
    fireEvent.pointerMove(canvas, {
      pointerId: 9,
      clientX: nvdaScreen.x + 12,
      clientY: nvdaScreen.y
    })
    const lostEvent = new Event('lostpointercapture', { bubbles: true })
    Object.assign(lostEvent, { pointerId: 9 })
    fireEvent(canvas, lostEvent)
    fireEvent.pointerMove(canvas, {
      pointerId: 9,
      clientX: nvdaScreen.x + 1600,
      clientY: nvdaScreen.y
    })
    fireEvent.pointerUp(canvas, {
      pointerId: 9,
      clientX: nvdaScreen.x + 1600,
      clientY: nvdaScreen.y
    })

    fireEvent.click(screen.getByRole('button', { name: 'Fit graph to view' }))
    const zoomText = screen.getByText(/^\d+%$/).textContent ?? '0%'
    expect(Number.parseInt(zoomText, 10)).toBeGreaterThanOrEqual(initialZoomPct - 5)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('includes user-dragged orb positions when fitting graph to view', () => {
    const { canvas, nvdaScreen, initialZoomPct } = setupWorldCanvas()

    fireEvent.pointerDown(canvas, {
      button: 0,
      pointerId: 11,
      clientX: nvdaScreen.x,
      clientY: nvdaScreen.y
    })
    fireEvent.pointerMove(canvas, {
      pointerId: 11,
      clientX: nvdaScreen.x + 1600,
      clientY: nvdaScreen.y + 900
    })
    fireEvent.pointerUp(canvas, {
      pointerId: 11,
      clientX: nvdaScreen.x + 1600,
      clientY: nvdaScreen.y + 900
    })

    // Dragging an orb must not cause live mid-drag camera shifts before Fit is requested.
    expect(screen.getByText(`${initialZoomPct}%`)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Fit graph to view' }))
    const afterButtonZoom = Number.parseInt(
      (screen.getByText(/^\d+%$/).textContent ?? '').replace('%', ''),
      10
    )
    expect(afterButtonZoom).toBeLessThan(initialZoomPct)
  })
})
