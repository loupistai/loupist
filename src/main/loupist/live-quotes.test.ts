import { expect, it } from 'vitest'
import type { WatchEntry } from '../../shared/desktop-assets'
import { PortfolioParams } from '../../shared/rpc-contract/loupist-params'
import { ChartStore } from './chart-store'
import { LiveQuotes } from './live-quotes'

it('isolates same-symbol quotes by listing and workspace when the feed has no market or currency', () => {
  const entries: WatchEntry[] = [
    { id: 'a', status: 'manual', asset: { name: 'XYZ', market: 'M1', currency: 'USD' } },
    { id: 'b', status: 'manual', asset: { name: 'XYZ', market: 'M2', currency: 'GBp' } }
  ]
  const charts = new ChartStore(':memory:')
  const prices = new LiveQuotes(() => {})
  function tick(objectId: string, price: number) {
    const { state } = charts.run(
      'one',
      {
        objectId,
        selector: 'id:one',
        command: {
          action: 'stream',
          streamId: 'source',
          seq: 1,
          frames: [{ type: 'tick', atMs: 1000, price }]
        }
      },
      'agent'
    )
    prices.chart('one', state!)
  }
  try {
    tick('XYZ', 7)
    expect(prices.snapshot('one', entries).quotes).toEqual({})
    tick('watch:b', 450)
    expect(prices.snapshot('one', entries).quotes).toEqual({
      b: { source: 'chart', observedMs: 1000, price: 450, currency: 'GBp' }
    })
    expect(prices.snapshot('two', entries).quotes).toEqual({})
  } finally {
    prices.clear()
    charts.close()
  }
})

function publish(
  prices: LiveQuotes,
  book: string,
  holdings: {
    price: number
    currency: string | null
    market?: string
    assetId?: string
    unit?: string
  }[],
  observedUs = 1000000
) {
  const request = PortfolioParams.parse({
    selector: 'id:one',
    requestId: book,
    action: 'stream',
    frame: {
      schema: 'portfolio.v1',
      book,
      stream: 'api',
      seq: 1,
      baseRevision: 0,
      observedUs,
      kind: 'snapshot',
      complete: true,
      holdings: holdings.map(({ price, unit, ...listing }, i) => ({
        positionId: String(i),
        name: 'XYZ',
        ...listing,
        unit: unit ?? 'shares',
        quantity: { value: '1', scale: 0 },
        quote: { price }
      }))
    }
  })
  prices.portfolio(request, {
    objectRef: book,
    mode: 'live',
    requestId: book,
    status: 'committed',
    revision: 1,
    cursor: 1
  })
}

function watch(id: string, market = '', currency = ''): WatchEntry {
  return { id, status: 'manual', asset: { name: 'XYZ', market, currency } }
}

it('keeps bare asset IDs in the same conflict pool as ticker matches in either row order', () => {
  const prices = new LiveQuotes(() => {})
  const holdings = [
    { market: 'M1', currency: 'USD', price: 7 },
    { market: 'M2', currency: 'KRW', price: 23, assetId: 'XYZ' }
  ]
  try {
    for (const rows of [holdings, holdings.toReversed()]) {
      publish(prices, 'first', rows)
      expect(prices.snapshot('one', [watch('a')]).quotes).toEqual({})
      expect(prices.snapshot('one', [watch('a', 'M2', 'KRW')]).quotes.a?.price).toBe(23)
    }
  } finally {
    prices.clear()
  }
})

it('resolves live prices by listing before comparing timestamps across books', () => {
  const prices = new LiveQuotes(() => {})
  const entry = watch('a', 'LN')
  try {
    publish(prices, 'exact', [{ assetId: 'watch:a', market: 'LN', currency: 'GBP', price: 1.2 }])
    publish(prices, 'fallback', [{ market: 'LN', currency: 'GBX', price: 120 }], 2000000)
    expect(prices.snapshot('one', [entry]).quotes.a).toMatchObject({ currency: 'GBP', price: 1.2 })
    publish(prices, 'conflict', [{ assetId: 'watch:a', market: 'LN', currency: 'GBX', price: 120 }])
    expect(prices.snapshot('one', [entry]).quotes).toEqual({})
    const alias = { ...entry, asset: { ...entry.asset, name: 'watch:a' }, id: 'b' }
    expect(prices.snapshot('one', [alias]).quotes).toEqual({})
  } finally {
    prices.clear()
  }
})

it('never borrows the watch currency for a holding that omitted its denomination', () => {
  const prices = new LiveQuotes(() => {})
  const listing = { assetId: 'watch:a', market: 'LN' }
  try {
    publish(prices, 'unknown', [{ ...listing, currency: null, price: 450 }], 2000000)
    const qualified = watch('a', 'LN', 'GBP')
    expect(prices.snapshot('one', [qualified]).quotes).toEqual({})
    publish(prices, 'known', [{ ...listing, currency: 'GBP', price: 4.5 }])
    expect(prices.snapshot('one', [qualified]).quotes.a).toMatchObject({
      price: 4.5,
      currency: 'GBP'
    })
    expect(prices.snapshot('one', [watch('a', 'LN')]).quotes).toEqual({})
  } finally {
    prices.clear()
  }
})

it('does not allocate the leftover denomination to a less specific watch on the same market', () => {
  const prices = new LiveQuotes(() => {})
  try {
    publish(prices, 'first', [{ market: 'LN', currency: 'GBP', price: 4.5 }])
    publish(prices, 'other', [{ market: 'LN', currency: 'GBX', price: 450 }], 2000000)
    const rows = [watch('a', 'LN'), watch('b', 'LN', 'GBP')]
    expect(prices.snapshot('one', rows).quotes).toEqual({
      b: { source: 'portfolio', price: 4.5, observedMs: 1000, currency: 'GBP' }
    })
  } finally {
    prices.clear()
  }
})

it('publishes daily changePercent from referenceClose and never wipes a portfolio daily % when chart lacks a baseline', () => {
  const charts = new ChartStore(':memory:')
  const prices = new LiveQuotes(() => {})
  const entries: WatchEntry[] = [
    { id: 'a', status: 'manual', asset: { name: 'ABC', market: 'KRX', currency: 'KRW' } }
  ]
  try {
    const request = PortfolioParams.parse({
      selector: 'id:one',
      requestId: 'book',
      action: 'stream',
      frame: {
        schema: 'portfolio.v1',
        book: 'book',
        stream: 'api',
        seq: 1,
        baseRevision: 0,
        observedUs: 1_000_000,
        kind: 'snapshot',
        complete: true,
        holdings: [
          {
            positionId: 'p1',
            assetId: 'watch:a',
            name: 'ABC',
            market: 'KRX',
            currency: 'KRW',
            unit: 'shares',
            quantity: { value: '1', scale: 0 },
            quote: { price: 71400, changePercent: 2 }
          }
        ]
      }
    })
    prices.portfolio(request, {
      objectRef: 'book',
      mode: 'live',
      requestId: 'book',
      status: 'committed',
      revision: 1,
      cursor: 1
    })
    // Single-day 1m stream without referenceClose has undefined changePercent -> keeps portfolio daily %.
    const unbaselined = charts.run(
      'one',
      {
        objectId: 'watch:a',
        selector: 'id:one',
        command: {
          action: 'stream',
          streamId: 's',
          seq: 1,
          frames: [{ type: 'tick', atMs: 2_000, price: 72100 }]
        }
      },
      'agent'
    ).state!
    prices.chart('one', unbaselined)
    expect(prices.snapshot('one', entries).quotes.a).toMatchObject({
      source: 'chart',
      price: 72100,
      changePercent: 2
    })

    // Stream with inline referenceClose publishes true daily % and basis/session.
    const baselined = charts.run(
      'one',
      {
        objectId: 'watch:a',
        selector: 'id:one',
        command: {
          action: 'stream',
          streamId: 's',
          seq: 2,
          frames: [
            {
              type: 'tick',
              atMs: 3_000,
              price: 72800,
              referenceClose: 70000,
              basis: 'prev_close',
              session: 'regular'
            }
          ]
        }
      },
      'agent'
    ).state!
    prices.chart('one', baselined)
    expect(prices.snapshot('one', entries).quotes.a).toMatchObject({
      source: 'chart',
      price: 72800,
      changePercent: 4,
      basis: 'prev_close',
      session: 'regular'
    })
  } finally {
    prices.clear()
    charts.close()
  }
})
