import { createHash } from 'node:crypto'
import {
  bucket,
  isIntraday,
  normalizeSessionTimezone,
  type ChartCoverage,
  type ChartTail,
  type ChartState
} from '../../shared/chart'
import { resolveHeadlineQuote, type ChartQuoteRef } from '../../shared/chart-headline'
import { maxBars, type ChartBar, type ChartCommand } from '../../shared/rpc-contract/chart-params'
import type { StoredChart } from './chart-drawings'
import { requireThat } from './contract'

type Batch = Extract<ChartCommand, { action: 'stream' }>

export function refreshFeedQuote(
  state: StoredChart,
  quote: { price: number; observedMs: number }
): NonNullable<NonNullable<ChartState['feed']>['quote']> {
  const q = resolveHeadlineQuote(state, quote.price, quote.observedMs)
  return {
    price: q.price,
    observedMs: q.observedMs,
    ...(q.changePercent !== undefined ? { changePercent: q.changePercent } : {}),
    ...(q.basis !== undefined ? { basis: q.basis } : {}),
    ...(q.session !== undefined ? { session: q.session } : {}),
    ...(q.referenceClose !== undefined ? { referenceClose: q.referenceClose } : {})
  }
}

function applyInlineQuote(
  current: ChartQuoteRef | undefined,
  frame: {
    referenceClose?: number
    changePercent?: number
    basis?: ChartQuoteRef['basis']
    session?: ChartQuoteRef['session']
    referenceAtMs?: number
  },
  fallbackAtMs?: number
): ChartQuoteRef | undefined {
  if (
    frame.referenceClose === undefined &&
    frame.changePercent === undefined &&
    frame.basis === undefined &&
    frame.session === undefined
  ) {
    return current
  }
  const hasNewRef = frame.referenceClose !== undefined || frame.changePercent !== undefined
  const basis = frame.basis ?? current?.basis
  const session = frame.session ?? current?.session
  const referenceAtMs =
    frame.referenceAtMs !== undefined
      ? frame.referenceAtMs
      : hasNewRef
        ? fallbackAtMs
        : current?.referenceAtMs
  return {
    ...(hasNewRef ? {} : current),
    ...(frame.referenceClose !== undefined ? { referenceClose: frame.referenceClose } : {}),
    ...(frame.changePercent !== undefined ? { changePercent: frame.changePercent } : {}),
    ...(basis !== undefined ? { basis } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(referenceAtMs !== undefined ? { referenceAtMs } : {})
  }
}

export function applyFrames(state: StoredChart, batch: Batch, now: number): StoredChart {
  const { seq, streamId, frames } = batch
  const digest = createHash('sha256')
    .update(JSON.stringify(batch.recovery ? { recovery: true, frames } : frames))
    .digest('hex')
  const prev = state.feed
  if (prev) {
    requireThat(prev.streamId === streamId, 'Load a fresh snapshot before switching feeds')
    if (seq === prev.seq && digest === prev.digest) {
      return state
    }
    requireThat(seq > prev.seq, 'Conflicting sequence')
  }
  if (seq !== (prev?.seq ?? 0) + 1) {
    return {
      ...state,
      feed: {
        streamId,
        seq: 0,
        digest: '',
        received: now,
        ...prev,
        reconnecting: true,
        recoverySeq: Math.max(seq - 1, prev?.recoverySeq ?? 0)
      }
    }
  }
  const feed: NonNullable<ChartState['feed']> = {
    streamId,
    seq,
    digest,
    received: now,
    reconnecting: false,
    synthetic: state.synthetic,
    quote: prev?.quote,
    pricedAt: prev?.pricedAt ?? (prev?.quote ? prev.received : undefined),
    recovering: batch.recovery || seq <= (prev?.recoverySeq ?? 0),
    recoverySeq: prev?.recoverySeq && prev.recoverySeq > seq ? prev.recoverySeq : undefined,
    recoveredThrough: prev?.recoveredThrough,
    lastTick: prev?.lastTick
  }
  const hasBarFrame = frames.some(
    (f) => f.type !== 'heartbeat' && f.type !== 'reconnect' && f.type !== 'quote'
  )
  const bars = hasBarFrame ? state.bars.slice() : state.bars
  const tickTz = isIntraday(state.resolution)
    ? undefined
    : normalizeSessionTimezone(state.sessionTimezone)
  let quoteRef = state.quoteRef
  let changed = false
  let quoted = false
  let quoteUpdated = false
  for (const frame of frames) {
    if (frame.type === 'heartbeat' || frame.type === 'reconnect') {
      if (frame.type === 'reconnect' || (!quoted && prev?.reconnecting)) {
        feed.reconnecting = true
      }
      continue
    }
    if (frame.type === 'quote') {
      quoteRef = applyInlineQuote(quoteRef, frame)
      quoteUpdated = true
      continue
    }
    const last = bars.at(-1)
    let next: ChartBar
    if (frame.type === 'tick') {
      const { price, atMs, size } = frame
      requireThat(
        feed.lastTick === undefined || atMs >= feed.lastTick,
        'Late trade requires a correction'
      )
      const timestamp = bucket(atMs, state.resolution, tickTz)
      if (last?.timestamp === timestamp) {
        requireThat(
          last.open != null &&
            last.high != null &&
            last.low != null &&
            feed.lastTick !== undefined &&
            bucket(feed.lastTick, state.resolution, tickTz) === timestamp,
          'Cannot mix ticks with a bar image'
        )
        next = {
          ...last,
          close: price,
          high: Math.max(last.high, price),
          low: Math.min(last.low, price),
          volume: last.volume == null || size == null ? null : last.volume + size
        }
        requireThat(next.volume === null || Number.isFinite(next.volume), 'Invalid volume')
      } else {
        next = {
          timestamp,
          open: price,
          high: price,
          low: price,
          close: price,
          volume: size ?? null
        }
      }
      feed.lastTick = atMs
      const nextQuoteRef = applyInlineQuote(quoteRef, frame, atMs)
      if (nextQuoteRef !== quoteRef) {
        quoteRef = nextQuoteRef
        quoteUpdated = true
      }
    } else if (frame.type === 'correct') {
      const index = bars.findIndex((row) => row.timestamp === frame.bar.timestamp)
      requireThat(
        index !== -1 && frame.baseRevision === state.revision,
        'Unknown bar or stale revision'
      )
      bars[index] = frame.bar
      if (index === bars.length - 1) {
        feed.lastTick = undefined
      }
      changed = true
      continue
    } else if (frame.type === 'bar') {
      next = frame.bar
      requireThat(bucket(next.timestamp, state.resolution) === next.timestamp, 'Unaligned bar')
      requireThat(
        feed.lastTick === undefined ||
          bucket(feed.lastTick, state.resolution, tickTz) !== next.timestamp,
        'Cannot mix bars with ticks'
      )
      feed.lastTick = undefined
      const nextQuoteRef = applyInlineQuote(quoteRef, frame, next.timestamp)
      if (nextQuoteRef !== quoteRef) {
        quoteRef = nextQuoteRef
        quoteUpdated = true
      }
    } else {
      continue
    }
    quoted = true
    requireThat(!last || next.timestamp >= last.timestamp, 'Use correct for historical bars')
    if (last?.timestamp === next.timestamp) {
      bars[bars.length - 1] = next
    } else {
      bars.push(next)
    }
    changed = true
  }
  const nextBars = bars.length > maxBars ? bars.slice(-maxBars) : bars
  const last = nextBars.at(-1)
  if (!quoted && prev?.recovering) {
    feed.recovering = true
  }
  if (!quoted && prev?.reconnecting) {
    feed.reconnecting = true
  }
  if (quoted && last) {
    feed.pricedAt = now
    if (
      batch.recovery ||
      seq <= (prev?.recoverySeq ?? 0) ||
      prev?.reconnecting ||
      feed.reconnecting
    ) {
      feed.recoveredThrough = last.timestamp
    }
  }
  const nextState: StoredChart = {
    ...state,
    bars: nextBars,
    feed,
    quoteRef,
    revision: state.revision + Number(changed)
  }
  if ((changed || quoteUpdated) && last && (quoted || feed.quote)) {
    const baseQuote =
      quoted || changed
        ? { price: last.close, observedMs: feed.lastTick ?? last.timestamp }
        : { price: feed.quote!.price, observedMs: feed.quote!.observedMs }
    feed.quote = refreshFeedQuote(nextState, baseQuote)
  }
  return nextState
}

// Both inputs are displayed buckets. Eviction can also change the first partial bucket.
export function chartTail(
  before: ChartState,
  after: ChartState,
  batch: Batch,
  coverage: ChartCoverage
): ChartTail | undefined {
  if (after.cursor === before.cursor || batch.frames.some((f) => f.type === 'correct')) {
    return
  }
  const { revision, tf, feed, bars, quoteRef, headline } = after
  const base = {
    signalLinks: before.signalLinks === after.signalLinks ? undefined : after.signalLinks,
    baseCursor: before.cursor,
    baseRevision: before.revision,
    revision,
    tf,
    feed,
    quoteRef,
    headline,
    coverage
  }
  if (before.revision === revision || !bars.length) {
    return { ...base, drop: 0, from: before.bars.length, bars: [] }
  }
  let drop = 0
  while (drop < before.bars.length && before.bars[drop].timestamp < bars[0].timestamp) {
    drop++
  }
  if (before.bars.length - drop > bars.length) {
    return
  }
  const from = Math.max(0, before.bars.length - drop - 1)
  const first =
    from &&
    (drop ||
      (tf !== before.resolution &&
        before.bars[0].timestamp === bars[0].timestamp &&
        JSON.stringify(bars[0]) !== JSON.stringify(before.bars[0])))
      ? bars[0]
      : undefined
  return { ...base, drop, first, from, bars: bars.slice(from) }
}
