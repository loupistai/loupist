import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { ChartParams } from '../../shared/rpc-contract/chart-params'
import { PortfolioParams, type PortfolioRequest } from '../../shared/rpc-contract/loupist-params'
import {
  accountMessage,
  chartMessage,
  type Destination
} from '../../shared/rpc-contract/stream-destinations'
import type { Access } from './workspace-access'
import { runChartRequest } from './chart-control'
import { chartScope } from './investment-storage'
import { requireThat } from './contract'
import { admitWork } from './updates/drain'

export type AccountStream = (
  scope: string,
  req: PortfolioRequest,
  current: () => boolean
) => Promise<unknown>
type Binding = Pick<Access, 'scope' | 'project' | 'workspace' | 'instance' | 'cwd'>
type Writes = Record<string, Destination>
export type ProgramData = {
  attach(input: Readable, replies: Writable): void
  close(): Promise<void>
}

export function programWriters(account: AccountStream) {
  const leases = new Map<string, symbol>()
  return (binding: Binding) =>
    (writes: Writes, live: () => boolean): ProgramData => {
      const selector = `id:${binding.workspace}`
      const expectedScope = chartScope(
        binding.project,
        binding.workspace,
        binding.instance,
        binding.cwd
      )
      const token = Symbol()
      const lanes = new Map(
        Object.entries(writes).map(([target, route]) => {
          const key =
            'book' in route
              ? JSON.stringify(['book', route.book])
              : JSON.stringify(['chart', expectedScope, route.chart])
          requireThat(!leases.has(key), 'writer_busy')
          return [target, { key, route, tail: Promise.resolve(), pending: 0 }]
        })
      )
      for (const { key } of lanes.values()) {
        leases.set(key, token)
      }
      let bytes = 0
      let closed = false
      const close = async () => {
        closed = true
        await Promise.all(Array.from(lanes.values(), (lane) => lane.tail))
        for (const { key } of lanes.values()) {
          if (leases.get(key) === token) {
            leases.delete(key)
          }
        }
      }
      const attach = (input: Readable, replies: Writable) => {
        replies.on('error', () => {})
        const reply = (target: string, status: string, seq?: number, revision?: number) => {
          if (!replies.writable || replies.destroyed || replies.writableNeedDrain) {
            return
          }
          replies.write(`${JSON.stringify({ target, status, seq, revision })}\n`)
        }
        readData(input, (packet, size) => {
          const target =
            packet && typeof packet === 'object' && 'target' in packet ? packet.target : undefined
          const lane = typeof target === 'string' && lanes.get(target)
          if (!lane || typeof target !== 'string' || closed) {
            return reply('', 'rejected')
          }
          if (lane.pending >= 16 || bytes + size > 4 * 1024 * 1024) {
            return reply(target, 'busy')
          }
          const valid = () => live() && leases.get(lane.key) === token
          bytes += size
          lane.pending++
          lane.tail = lane.tail
            .then(() =>
              admitWork(async () => {
                requireThat(valid(), 'denied')
                const { route } = lane
                if ('chart' in route) {
                  const { seq, frames, recovery } = chartMessage.parse(packet)
                  const req = ChartParams.parse({
                    selector,
                    expectedScope,
                    objectId: route.chart,
                    command: {
                      action: 'stream',
                      streamId: route.streamId,
                      tf: route.tf,
                      seq,
                      frames,
                      recovery
                    }
                  })
                  const result = await runChartRequest(req, valid)
                  const stored = 'feed' in result ? result.feed?.seq : undefined
                  reply(target, stored === seq ? 'committed' : 'gap', stored)
                } else {
                  const { frame } = accountMessage.parse(packet)
                  requireThat(
                    frame.book === route.book && frame.stream === route.streamId,
                    'denied'
                  )
                  const req = PortfolioParams.parse({
                    selector,
                    action: 'stream',
                    requestId: randomUUID(),
                    frame,
                    marksOnly: route.marksOnly
                  })
                  const result = await account(binding.scope, req, valid)
                  requireThat(
                    result &&
                      typeof result === 'object' &&
                      'status' in result &&
                      typeof result.status === 'string' &&
                      'revision' in result &&
                      typeof result.revision === 'number',
                    'invalid_receipt'
                  )
                  reply(
                    target,
                    result.status,
                    req.action === 'stream' ? req.frame.seq : undefined,
                    result.revision
                  )
                }
              })
            )
            .catch(() => reply(target, 'unconfirmed'))
            .finally(() => {
              lane.pending--
              bytes -= size
            })
        })
      }
      return { attach, close }
    }
}

// Restrict a child pipe to the destinations reviewed at launch, never forward arbitrary RPC.
export function readData(input: Readable, accept: (packet: unknown, size: number) => void) {
  const prefix = 'LOUPIST_DATA '
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const limit = 1024 * 1024
  let line = ''
  let skip = false
  input.on('data', (chunk: Buffer) => {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset)
      const next = end === -1 ? chunk.length : end
      skip ||= line.length + next - offset > limit
      if (!skip) {
        line += chunk.toString('latin1', offset, next)
      }
      if (end === -1) {
        break
      }
      offset = end + 1
      const record = line
      const dropped = skip
      line = ''
      skip = false
      if (dropped) {
        accept(null, 0)
      } else if (record.startsWith(prefix)) {
        let data: unknown
        try {
          data = JSON.parse(decoder.decode(Buffer.from(record.slice(prefix.length), 'latin1')))
        } catch {
          data = null
        }
        accept(data, record.length)
      }
    }
  })
}
