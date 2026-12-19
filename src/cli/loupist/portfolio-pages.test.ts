import { expect, it } from 'vitest'
import { PortfolioPages } from './portfolio-pages'

it('keeps partial snapshots out of the ledger and merges only contiguous changes to the same account', () => {
  const header = {
    schema: 'portfolio.v1',
    stream: 'balances',
    book: 'demo',
    seq: 10,
    observedUs: 123,
    baseRevision: 3
  }
  const row = (positionId: string) => ({
    positionId,
    name: positionId,
    unit: 'coin',
    quantity: { value: '1', scale: 0 }
  })
  const page = (page: number, name: string) => ({
    ...header,
    kind: 'snapshot-page',
    page,
    pages: 2,
    holdings: [row(name)]
  })
  const delta = {
    ...header,
    kind: 'delta',
    seq: 11,
    observedUs: 124,
    removed: ['BTC'],
    upserts: [row('SOL')]
  }
  const account = new PortfolioPages()
  expect(account.collect(page(2, 'BTC'))).toEqual({ received: 1, pages: 2 })
  expect(account.collect(page(2, 'BTC'))).toEqual({ received: 1, pages: 2 })
  expect(() => account.finish()).toThrow('Missing portfolio pages')
  expect(() => account.collect({ ...delta, book: 'other' })).toThrow('Account changed')
  expect(() => account.collect({ ...delta, seq: 12 })).toThrow('Account changed')
  expect(account.collect(delta)).toEqual({ received: 1, pages: 2, pending: 1 })
  expect(account.collect(page(1, 'ETH'))).toMatchObject({
    frame: {
      kind: 'snapshot',
      complete: true,
      seq: 11,
      observedUs: 124,
      baseRevision: 3,
      holdings: [{ positionId: 'ETH' }, { positionId: 'SOL' }]
    }
  })
  account.finish()
})
