import type { Book, BookInfo, PortfolioCommit } from '../../../shared/loupist/portfolio'
import type { PortfolioFrame, Position } from '../../../shared/rpc-contract/loupist-params'
import { requireThat } from '../contract'

type InverseDelta = { drop: string[]; restore: [number, Position][] }

export function sameHolding(a: Position, b: Position | undefined) {
  return (
    a === b ||
    (b !== undefined &&
      a.positionId === b.positionId &&
      a.name === b.name &&
      a.unit === b.unit &&
      (a.assetId ?? null) === (b.assetId ?? null) &&
      (a.market ?? null) === (b.market ?? null) &&
      (a.currency ?? null) === (b.currency ?? null) &&
      (a.isCash ?? false) === (b.isCash ?? false) &&
      a.quantity.value === b.quantity.value &&
      a.quantity.scale === b.quantity.scale &&
      a.costBasis?.amount.value === b.costBasis?.amount.value &&
      a.costBasis?.amount.scale === b.costBasis?.amount.scale &&
      a.costBasis?.unit === b.costBasis?.unit &&
      a.costBasis?.currency === b.costBasis?.currency)
  )
}

export function inverse({ positions, ...head }: Book, frame: PortfolioFrame | undefined) {
  if (frame?.kind !== 'delta' || head.undoRevision === undefined) {
    return { ...head, positions }
  }
  const drop = frame.upserts.map((row) => row.positionId)
  const touched = new Set([...drop, ...frame.removed])
  const restore: InverseDelta['restore'] = []
  positions.forEach((row, index) => {
    if (touched.has(row.positionId)) {
      restore.push([index, row])
    }
  })
  return { ...head, delta: { drop, restore } }
}

function restorePositions(current: Book | undefined, delta: InverseDelta) {
  requireThat(current, 'corrupt')
  const drop = new Set(delta.drop)
  const positions = current.positions.filter((row) => !drop.has(row.positionId))
  for (const [index, row] of delta.restore) {
    requireThat(index <= positions.length, 'corrupt')
    positions.splice(index, 0, row)
  }
  return positions
}

export function describe(
  prior: Book,
  { positions, ...head }: Book,
  action: PortfolioCommit['action'],
  requestId: string
): PortfolioCommit {
  const before = new Map(prior.positions.map((row) => [row.positionId, row]))
  let upserts = 0
  for (const row of positions) {
    const old = before.get(row.positionId)
    if (!sameHolding(row, old)) {
      upserts++
    }
    before.delete(row.positionId)
  }
  return {
    ...head,
    action,
    requestId,
    upserts,
    removed: before.size,
    ...(action === 'undo' ? { revertedRevision: prior.undoRevision ?? prior.revision } : {})
  }
}

export type Before = (Book | (BookInfo & { delta: InverseDelta })) & { change?: PortfolioCommit }

export function previousBook(
  name: string,
  { change: _change, ...stored }: Before,
  current?: Book
): Book {
  const book = 'delta' in stored ? restore(stored, current) : stored
  requireThat(book.book === name && book.name && book.mode, 'corrupt')
  return book
}

function restore({ delta, ...head }: BookInfo & { delta: InverseDelta }, current?: Book): Book {
  return { ...head, positions: restorePositions(current, delta) }
}

export function addsPosition(prior: Book, book: Book) {
  if (
    prior.stale ||
    !prior.stream ||
    prior.stream !== book.stream ||
    prior.seq + 1 !== book.seq ||
    book.mode !== 'live'
  ) {
    return false
  }
  const held = (row: Book['positions'][number]) => !row.isCash && /[1-9]/.test(row.quantity.value)
  const existing = new Set(prior.positions.filter(held).map((row) => row.positionId))
  return book.positions.some((row) => held(row) && !existing.has(row.positionId))
}
