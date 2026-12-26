import { z } from 'zod'
import {
  maxPortfolioFrameBytes,
  maxPortfolioPositions,
  portfolioFrame,
  type PortfolioFrame,
  type Position
} from '../../shared/rpc-contract/loupist-params'
import { RuntimeClientError } from '../runtime/connection/types'

const pagination = z.looseObject({
  page: z.int().min(1),
  pages: z.int().min(1).max(256)
})
type Snapshot = Extract<PortfolioFrame, { kind: 'snapshot' }>
type Delta = Extract<PortfolioFrame, { kind: 'delta' }>
type Batch = {
  base: Omit<Snapshot, 'holdings'>
  pages: number
  pending: Delta[]
  header: string
  rows: Map<number, Position[]>
  count: number
  bytes: number
}

function invalid(reason: string): never {
  throw new RuntimeClientError('invalid_argument', reason)
}

// Pages never reach the ledger until the entire account passes snapshot validation.
export class PortfolioPages {
  private batch?: Batch

  finish() {
    if (this.batch) {
      invalid('Missing portfolio pages. Resend the entire snapshot.')
    }
  }

  collect(
    input: unknown
  ): { frame: PortfolioFrame } | { received: number; pages: number; pending?: number } {
    if (
      !input ||
      typeof input !== 'object' ||
      !('kind' in input) ||
      input.kind !== 'snapshot-page'
    ) {
      const frame = this.parse(input)
      const batch = this.batch
      if (!batch) {
        return { frame }
      }
      const previous = batch.pending.at(-1) ?? batch.base
      if (
        frame.kind !== 'delta' ||
        frame.book !== previous.book ||
        frame.stream !== previous.stream ||
        frame.baseRevision !== previous.baseRevision ||
        frame.observedUs < previous.observedUs ||
        frame.seq !== previous.seq + 1 ||
        batch.pending.length >= 256
      ) {
        invalid('Account changed during paging. Resend the entire snapshot.')
      }
      batch.bytes += Buffer.byteLength(JSON.stringify(frame))
      if (batch.bytes > maxPortfolioFrameBytes) {
        invalid('Too many changes during paging. Resend the entire snapshot.')
      }
      batch.pending.push(frame)
      return { received: batch.rows.size, pages: batch.pages, pending: batch.pending.length }
    }
    const parts = pagination.safeParse(input)
    if (!parts.success || parts.data.page > parts.data.pages || 'complete' in input) {
      invalid('Use page numbers 1 through pages and omit complete.')
    }
    const { page, pages, ...rest } = parts.data
    const frame = this.parse({ ...rest, kind: 'snapshot', complete: true })
    if (frame.kind !== 'snapshot' || !frame.holdings.length) {
      invalid('Expected a nonempty portfolio page.')
    }
    const { holdings, ...metadata } = frame
    const header = JSON.stringify({ ...metadata, pages })
    const batch: Batch = this.batch ?? {
      header,
      base: metadata,
      pages,
      pending: [],
      rows: new Map(),
      count: 0,
      bytes: 0
    }
    const previous = batch.rows.get(page)
    if (
      batch.header !== header ||
      (previous && JSON.stringify(previous) !== JSON.stringify(holdings))
    ) {
      invalid('Conflicting portfolio pages. Resend the entire snapshot.')
    }
    if (!previous) {
      batch.count += holdings.length
      batch.bytes += Buffer.byteLength(JSON.stringify(holdings))
      if (batch.count > maxPortfolioPositions || batch.bytes > maxPortfolioFrameBytes) {
        invalid('Account exceeds the position or snapshot size limit.')
      }
      batch.rows.set(page, holdings)
    }
    if (batch.rows.size < pages) {
      this.batch = batch
      return { received: batch.rows.size, pages }
    }
    this.batch = undefined
    const snapshot: Snapshot = {
      ...metadata,
      holdings: Array.from(
        { length: pages },
        (_, index) =>
          batch.rows.get(index + 1) ?? invalid('Incomplete portfolio snapshot. Resend all pages.')
      ).flat()
    }
    const combined = this.parse(snapshot)
    if (combined.kind !== 'snapshot' || !batch.pending.length) {
      return { frame: combined }
    }
    const positions = new Map(combined.holdings.map((row) => [row.positionId, row]))
    for (const delta of batch.pending) {
      for (const id of delta.removed) {
        if (!positions.delete(id)) {
          invalid('An updated position is missing from this snapshot.')
        }
      }
      for (const position of delta.upserts) {
        positions.set(position.positionId, position)
      }
      combined.seq = delta.seq
      combined.observedUs = delta.observedUs
    }
    return { frame: this.parse({ ...combined, holdings: [...positions.values()] }) }
  }

  private parse(input: unknown) {
    const result = portfolioFrame.safeParse(input)
    if (
      !result.success ||
      Buffer.byteLength(JSON.stringify(result.data)) > maxPortfolioFrameBytes
    ) {
      invalid('Check the portfolio frame format, size, timestamps and position IDs.')
    }
    return result.data
  }
}
