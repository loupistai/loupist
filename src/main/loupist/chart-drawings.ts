import { randomUUID } from 'node:crypto'
import type { ChartState } from '../../shared/chart'
import {
  validDrawingSteps,
  type ChartCommand,
  type Drawing,
  type Timeframe
} from '../../shared/rpc-contract/chart-params'
import type { Actor } from './chart-layout'
import { requireThat } from './contract'

type Edit = Extract<
  ChartCommand,
  {
    action: 'draw' | 'draw-update' | 'draw-delete' | 'draw-dismiss' | 'undo' | 'redo' | 'clear'
  }
>
type Change = { drop: string[]; put: Drawing[] }
type Stack = { undo: Change[]; redo: Change[] }
type History = Record<Actor, Stack> & { order: string[]; dismissed: string[] }
export type ChartSeries = Pick<ChartState, 'bars' | 'source' | 'events' | 'synthetic'>
export type StoredChart = ChartState & {
  acceptFirstFeed?: boolean
  drawingHistory?: History
  series?: Partial<Record<Timeframe, ChartSeries>>
}

const maxEdits = 500

function initialStack(drawings: Drawing[], author: Actor): Stack {
  const own = drawings.filter((d) => d.author === author).slice(-maxEdits)
  return { undo: own.map(({ id }) => ({ drop: [id], put: [] })), redo: [] }
}

export function visibleChart(stored: StoredChart, author?: Actor): ChartState {
  const { drawingHistory, series: _, acceptFirstFeed: _feed, ...state } = stored
  const dismissed = drawingHistory?.dismissed
  if (author !== 'agent' && dismissed?.length) {
    const hidden = new Set(dismissed)
    state.drawings = state.drawings.filter((d) => !hidden.has(d.id))
  }
  if (author) {
    state.canUndo = drawingHistory
      ? drawingHistory[author].undo.length > 0
      : state.drawings.some((d) => d.author === author)
    state.canRedo = !!drawingHistory?.[author].redo.length
  }
  return state
}

function changeFor(
  drawings: Drawing[],
  author: Actor,
  command: Exclude<Edit, { action: 'draw-dismiss' }>,
  stack: Stack
): Change | undefined {
  switch (command.action) {
    case 'undo':
    case 'redo':
      return stack[command.action].at(-1)
    case 'clear':
      requireThat(!command.scope || command.layoutRevision !== undefined, 'Chart layout changed')
      return {
        drop: drawings
          .filter((d) => command.scope === 'all' || d.author === author)
          .map((d) => d.id),
        put: []
      }
    case 'draw': {
      const { layoutRevision: _, ...drawing } = command
      return { drop: [], put: [{ ...drawing, author, id: randomUUID() }] }
    }
    case 'draw-delete':
    case 'draw-update': {
      const drawing = drawings.find((d) => d.id === command.id)
      requireThat(drawing, 'Unknown drawing')
      if (command.action === 'draw-delete') {
        return { drop: [drawing.id], put: [] }
      }
      const { patch } = command
      requireThat(!drawing.locked || !patch.points, 'Drawing is locked')
      const points = patch.points ?? drawing.points
      requireThat(validDrawingSteps(drawing.kind, points.length), 'Incorrect anchor count')
      requireThat(!patch.levels || drawing.kind === 'fib', 'Only Fibonacci drawings have levels')
      const changes = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined)
      )
      const next = { ...drawing, ...changes, points }
      if (!next.text) {
        delete next.text
      }
      if (JSON.stringify(next) === JSON.stringify(drawing)) {
        return
      }
      return { drop: [drawing.id], put: [next] }
    }
  }
}

export function editDrawings(state: StoredChart, command: Edit, author: Actor): StoredChart {
  const { drawings } = state
  const prior: History = state.drawingHistory ?? {
    user: initialStack(drawings, 'user'),
    agent: initialStack(drawings, 'agent'),
    order: drawings.map((d) => d.id),
    dismissed: []
  }
  if (command.action === 'draw-dismiss') {
    const drawing = drawings.find((d) => d.id === command.id)
    requireThat(author === 'user' && drawing?.author === 'agent', 'Unknown drawing')
    if (prior.dismissed.includes(command.id)) {
      return state
    }
    return { ...state, drawingHistory: { ...prior, dismissed: [...prior.dismissed, command.id] } }
  }
  const stack = prior[author]
  const change = changeFor(drawings, author, command, stack)
  if (!change || (!change.put.length && !change.drop.length)) {
    return state
  }
  const byId = new Map(drawings.map((d) => [d.id, d]))
  const removed = change.drop.map((id) => {
    const drawing = byId.get(id)
    requireThat(drawing, 'Invalid drawing history')
    byId.delete(id)
    return drawing
  })
  for (const drawing of change.put) {
    requireThat(!byId.has(drawing.id), 'Invalid drawing history')
    byId.set(drawing.id, drawing)
  }
  requireThat(byId.size <= 2000, 'Drawing limit reached')
  const inverse = { drop: change.put.map((d) => d.id), put: removed }
  const history = { ...prior }
  history[author] =
    command.action === 'undo'
      ? { undo: stack.undo.slice(0, -1), redo: [...stack.redo, inverse] }
      : {
          undo: [...stack.undo, inverse].slice(-maxEdits),
          redo: command.action === 'redo' ? stack.redo.slice(0, -1) : []
        }
  // An older inverse from the other editor must never overwrite this edit.
  const other = author === 'user' ? 'agent' : 'user'
  const touched = new Set([...change.drop, ...inverse.drop])
  const independent = (entry: Change) =>
    !entry.drop.some((id) => touched.has(id)) && !entry.put.some((d) => touched.has(d.id))
  history[other] = {
    undo: prior[other].undo.filter(independent),
    redo: prior[other].redo.filter(independent)
  }
  // Preserve z-order across interleaved undo/redo, retaining only restorable IDs.
  const retained = new Set(byId.keys())
  for (const side of [history.agent, history.user]) {
    for (const entry of [...side.undo, ...side.redo]) {
      for (const drawing of entry.put) {
        retained.add(drawing.id)
      }
    }
  }
  history.order = [...new Set([...prior.order, ...byId.keys()])].filter((id) => retained.has(id))
  history.dismissed = prior.dismissed.filter((id) => retained.has(id))
  const ordered = history.order.flatMap((id) => byId.get(id) ?? [])
  return { ...state, drawings: ordered, drawingHistory: history }
}
