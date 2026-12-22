import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  accountMessage,
  chartMessage,
  streamDestinations,
  type Destination
} from '../../shared/rpc-contract/stream-destinations'
import { ChartParams } from '../../shared/rpc-contract/chart-params'
import { maxPortfolioFrameBytes, PortfolioParams } from '../../shared/rpc-contract/loupist-params'
import type { Feed } from '../../shared/chart'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'
import {
  hasAnyChatCallerSignal,
  hasCompleteSameHostChatCallerEnv
} from '../orchestration/identity/orchestration-compatibility-envelope'
import { readStdin } from './input'
import { submitPortfolio } from './portfolio'
import { PortfolioPages } from './portfolio-pages'

function invalid(): never {
  throw new RuntimeClientError(
    'invalid_argument',
    'Check the stream target, frame format and sequence.'
  )
}

function targets(input: unknown) {
  const parsed = streamDestinations.safeParse(input)
  if (!parsed.success) {
    invalid()
  }
  return new Map(Object.entries(parsed.data))
}

export function verifyChartSequence(receipt: unknown, seq: number) {
  const feed = receipt && typeof receipt === 'object' && 'feed' in receipt ? receipt.feed : null
  if (!feed || typeof feed !== 'object' || !('seq' in feed) || typeof feed.seq !== 'number') {
    throw new RuntimeClientError(
      'invalid_argument',
      'Missing chart sequence. Read the chart before resuming.'
    )
  }
  if (feed.seq !== seq) {
    throw new RuntimeClientError('invalid_argument', `Sequence gap. Resume at ${feed.seq + 1}.`, {
      acknowledgedSequence: feed.seq,
      expectedSequence: feed.seq + 1,
      receivedSequence: seq
    })
  }
}

async function deliver(
  context: HandlerContext,
  selector: string,
  route: Destination,
  message: unknown,
  pages: PortfolioPages
) {
  if ('chart' in route) {
    const parsed = chartMessage.safeParse(message)
    if (!parsed.success) {
      invalid()
    }
    const { seq, frames, recovery } = parsed.data
    const request = ChartParams.safeParse({
      selector,
      objectId: route.chart,
      command: { action: 'stream', streamId: route.streamId, tf: route.tf, seq, frames, recovery }
    })
    if (!request.success) {
      invalid()
    }
    const { result } = await context.client.call<{ feed: Feed; cursor: number }>(
      'investment.chart',
      request.data
    )
    verifyChartSequence(result, seq)
    return { status: 'committed', seq, received: result.feed.received, cursor: result.cursor }
  }
  const parsed = accountMessage.safeParse(message)
  if (
    !parsed.success ||
    parsed.data.frame.book !== route.book ||
    parsed.data.frame.stream !== route.streamId
  ) {
    invalid()
  }
  const packet = pages.collect(parsed.data.frame)
  if (!('frame' in packet)) {
    return { status: 'buffered', ...packet }
  }
  const request = PortfolioParams.safeParse({
    selector,
    action: 'stream',
    requestId: randomUUID(),
    frame: packet.frame,
    marksOnly: route.marksOnly
  })
  if (!request.success) {
    invalid()
  }
  const { result } = await submitPortfolio(context, request.data)
  return result
}

async function output(value: unknown) {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) {
    await once(process.stdout, 'drain')
  }
}

export async function streamTargets(context: HandlerContext, selector: string, input: unknown) {
  if (
    hasAnyChatCallerSignal(process.env) &&
    (context.client.isRemote || !hasCompleteSameHostChatCallerEnv(process.env))
  ) {
    throw new RuntimeClientError(
      'session_caller_missing',
      'Loupist could not identify this chat session on the current host.'
    )
  }
  const lanes = new Map(
    [...targets(input)].map(([alias, route]) => [
      alias,
      {
        route,
        pages: new PortfolioPages(),
        tail: Promise.resolve(),
        pending: 0,
        bytes: 0
      }
    ])
  )
  let index = 0
  try {
    for await (const line of readStdin('jsonl', maxPortfolioFrameBytes + 4096, true)) {
      const row = ++index
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        await output({ row, ok: false, code: 'invalid_json' })
        continue
      }
      const target =
        message &&
        typeof message === 'object' &&
        'target' in message &&
        typeof message.target === 'string'
          ? message.target
          : ''
      const lane = lanes.get(target)
      if (!lane) {
        await output({ row, ok: false, code: 'unknown_target' })
        continue
      }
      const bytes = Buffer.byteLength(line)
      if (lane.pending >= 64 || lane.bytes + bytes > 16 * 1024 * 1024) {
        await output({ row, target, ok: false, code: 'busy', retry: true })
        continue
      }
      lane.pending++
      lane.bytes += bytes
      lane.tail = lane.tail.then(async () => {
        try {
          const result = await deliver(context, selector, lane.route, message, lane.pages)
          await output({ row, target, ok: true, result })
        } catch (error) {
          lane.pages = new PortfolioPages()
          const code = error instanceof RuntimeClientError ? error.code : 'unconfirmed'
          const details =
            error instanceof RuntimeClientError &&
            (code === 'resnapshot_required' || code === 'invalid_argument')
              ? error.data
              : undefined
          await output({ row, target, ok: false, code, details })
        } finally {
          lane.pending--
          lane.bytes -= bytes
        }
      })
    }
  } finally {
    await Promise.all(Array.from(lanes.values(), (lane) => lane.tail))
  }
  if (!index) {
    invalid()
  }
  for (const [target, lane] of lanes) {
    try {
      lane.pages.finish()
    } catch {
      await output({ target, ok: false, code: 'incomplete_snapshot' })
    }
  }
}
