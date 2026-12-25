import type { Book, Proposal } from '../../../../shared/loupist/portfolio'
import type { Position } from '../../../../shared/rpc-contract/loupist-params'

export {
  computePortfolioAllocation,
  computePositionReturnPct,
  decimalSign,
  exactTotal,
  formatExactQuantity,
  formatPortfolioAmount,
  formatPortfolioTotals,
  formatPortfolioTotalsWithTone,
  formatPositionMeta,
  portfolioUnit,
  type CurrencyAllocationBucket,
  type DecimalSign
} from './portfolio-metrics'

const BOOK_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/

export function slugifyPortfolioBookId(
  name: string,
  existingIds: readonly string[],
  fallback: string
): string {
  const taken = new Set(existingIds)
  let base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
  if (!BOOK_ID_RE.test(base)) {
    base = fallback
  }
  if (!taken.has(base)) {
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) {
    suffix++
  }
  return `${base}-${suffix}`
}

export function isValidPortfolioBookId(value: string): boolean {
  return BOOK_ID_RE.test(value)
}

export function summarizeProposalChanges(proposal: Proposal): {
  added: Position[]
  updated: { before: Position; after: Position }[]
  removed: Position[]
  unchangedCount: number
} {
  const before = new Map(proposal.before.map((row) => [row.positionId, row]))
  const after = new Map(proposal.after.map((row) => [row.positionId, row]))
  const added: Position[] = []
  const updated: { before: Position; after: Position }[] = []
  const removed: Position[] = []
  let unchangedCount = 0

  for (const row of proposal.after) {
    const prev = before.get(row.positionId)
    if (!prev) {
      added.push(row)
    } else if (JSON.stringify(prev) !== JSON.stringify(row)) {
      updated.push({ before: prev, after: row })
    } else {
      unchangedCount++
    }
  }
  for (const row of proposal.before) {
    if (!after.has(row.positionId)) {
      removed.push(row)
    }
  }
  return { added, updated, removed, unchangedCount }
}

export function proposalDiff(proposal: Proposal, prior?: Book) {
  const rows: { field: string; before: string; after: string }[] = []
  function add(field: string, before: unknown, after: unknown) {
    rows.push({ field, before: JSON.stringify(before) ?? '—', after: JSON.stringify(after) ?? '—' })
  }
  for (const key of ['stream', 'seq', 'observedUs'] as const) {
    add(key, prior?.[key], proposal.frame[key])
  }
  const before = new Map(proposal.before.map((row) => [row.positionId, row]))
  const after = new Map(proposal.after.map((row) => [row.positionId, row]))
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(id)
    const next = after.get(id)
    for (const key of [
      'name',
      'market',
      'assetId',
      'currency',
      'unit',
      'isCash',
      'quantity',
      'valuation',
      'quote',
      'costBasis',
      'unrealizedPnl'
    ] as const) {
      const a = previous?.[key]
      const b = next?.[key]
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        add(`${JSON.stringify(id)} · ${key}`, a, b)
      }
    }
  }
  return rows
}
