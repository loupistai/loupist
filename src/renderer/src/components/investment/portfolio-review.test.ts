import { expect, it } from 'vitest'
import {
  computePortfolioAllocation,
  computePositionReturnPct,
  exactTotal,
  formatExactQuantity,
  proposalDiff,
  summarizeProposalChanges
} from './portfolio-review'
import { portfolioFrame, position } from '../../../../shared/rpc-contract/loupist-params'

it('adds exact signed quantities before formatting below the display threshold', () => {
  expect(exactTotal(['9007199254740993', '-9007199254740992'], 'en')).toBe('1')
  expect(exactTotal(['0.000000001'], 'en')).toBe('< 0.00000001')
  expect(exactTotal(['-0.1', '0.10'], 'en')).toBe('0')
})
it('exposes a valuation-only change with measurement and frame clocks', () => {
  const before = position.parse({
    positionId: 'A',
    name: 'A',
    unit: 'shares',
    quantity: { value: '1', scale: 0 }
  })
  const after = {
    ...before,
    valuation: { amount: { value: '9999', scale: 0 }, observedUs: 9, unit: 'USD', currency: 'USD' }
  }
  const frame = portfolioFrame.parse({
    schema: 'portfolio.v1',
    kind: 'snapshot',
    complete: true,
    book: 'x',
    stream: 'source',
    baseRevision: 1,
    seq: 2,
    observedUs: 10,
    holdings: [after]
  })
  const diff = proposalDiff(
    { id: 'test', digest: '', expires: 1, frame, before: [before], after: [after] },
    {
      book: 'x',
      name: 'Example',
      mode: 'paper',
      revision: 1,
      stale: false,
      positions: [before],
      stream: 'source',
      seq: 1,
      observedUs: 8
    }
  )
  expect(diff.map((row) => row.field)).toEqual(['stream', 'seq', 'observedUs', '"A" · valuation'])
  expect(diff[3].after).toContain('9999')
})
it('never mixes currencies in allocation weights and computes exact same-currency return percentages', () => {
  const krwStock = position.parse({
    positionId: '005930.KS',
    name: 'Samsung',
    unit: 'shares',
    currency: 'KRW',
    quantity: { value: '10', scale: 0 },
    costBasis: {
      amount: { value: '800000', scale: 0 },
      observedUs: 1,
      unit: 'KRW',
      currency: 'KRW'
    },
    valuation: {
      amount: { value: '900000', scale: 0 },
      observedUs: 1,
      unit: 'KRW',
      currency: 'KRW'
    },
    unrealizedPnl: {
      amount: { value: '100000', scale: 0 },
      observedUs: 1,
      unit: 'KRW',
      currency: 'KRW'
    }
  })
  const usdCash = position.parse({
    positionId: 'USD',
    name: 'USD Cash',
    unit: 'USD',
    currency: 'USD',
    isCash: true,
    quantity: { value: '1000.00', scale: 2 },
    valuation: {
      amount: { value: '1000.00', scale: 2 },
      observedUs: 1,
      unit: 'USD',
      currency: 'USD'
    }
  })
  const mixed = computePortfolioAllocation([krwStock, usdCash], 'en')
  expect(mixed.singleCurrencyWeights).toBeNull()
  expect(mixed.buckets).toHaveLength(2)

  const krwCash = position.parse({
    positionId: 'KRW',
    name: 'KRW Cash',
    unit: 'KRW',
    currency: 'KRW',
    isCash: true,
    quantity: { value: '100000', scale: 0 }
  })
  const single = computePortfolioAllocation([krwStock, krwCash], 'en')
  expect(single.singleCurrencyWeights?.get('005930.KS')).toBe(90)
  expect(single.singleCurrencyWeights?.get('KRW')).toBe(10)
  expect(single.buckets[0]).toMatchObject({ investedPct: 90, cashPct: 10 })

  expect(computePositionReturnPct(krwStock, 'en')).toEqual({ text: '+12.50%', sign: 'positive' })
  expect(
    computePositionReturnPct(
      {
        ...krwStock,
        unrealizedPnl: {
          amount: { value: '100', scale: 0 },
          observedUs: 1,
          unit: 'USD',
          currency: 'USD'
        }
      },
      'en'
    )
  ).toBeNull()
  expect(formatExactQuantity('4200000', 'en')).toBe('4,200,000')
  expect(formatExactQuantity('6500.00', 'en')).toBe('6,500')
  expect(formatExactQuantity('0.002500', 'en')).toBe('0.0025')
})

it('partitions proposal changes into added, updated, removed, and unchanged counts', () => {
  const base = position.parse({
    positionId: '005930.KS',
    name: 'Samsung',
    unit: 'shares',
    currency: 'KRW',
    quantity: { value: '10', scale: 0 }
  })
  const kept = position.parse({
    positionId: 'USD',
    name: 'USD Cash',
    unit: 'USD',
    currency: 'USD',
    isCash: true,
    quantity: { value: '500', scale: 0 }
  })
  const dropped = position.parse({
    positionId: 'ASML.AS',
    name: 'ASML',
    unit: 'shares',
    currency: 'EUR',
    quantity: { value: '2', scale: 0 }
  })
  const updated = { ...base, quantity: { value: '15', scale: 0 } }
  const added = position.parse({
    positionId: '000660.KS',
    name: 'SK hynix',
    unit: 'shares',
    currency: 'KRW',
    quantity: { value: '5', scale: 0 }
  })
  const frame = portfolioFrame.parse({
    schema: 'portfolio.v1',
    kind: 'snapshot',
    complete: true,
    book: 'b',
    stream: 's',
    baseRevision: 1,
    seq: 2,
    observedUs: 10,
    holdings: [updated, kept, added]
  })
  const summary = summarizeProposalChanges({
    id: 'p1',
    digest: '',
    expires: 1,
    frame,
    before: [base, kept, dropped],
    after: [updated, kept, added]
  })
  expect(summary.added.map((r) => r.positionId)).toEqual(['000660.KS'])
  expect(summary.updated.map((r) => r.after.positionId)).toEqual(['005930.KS'])
  expect(summary.removed.map((r) => r.positionId)).toEqual(['ASML.AS'])
  expect(summary.unchangedCount).toBe(1)
})
