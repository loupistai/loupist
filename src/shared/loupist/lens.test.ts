import { expect, it } from 'vitest'
import { adjusted } from './lens'

it('separates economic adjustments from adjusted corporate results', () => {
  const metric = 'unemployment_rate'
  for (const basis of [
    'Seasonally Adjusted',
    'SA',
    'Calendar-adjusted',
    '계절조정',
    '季節調整後'
  ]) {
    expect(adjusted({ metric, basis })).toBe(false)
  }
  expect(adjusted({ metric: 'adjusted:employment', basis: 'SA' })).toBe(false)
  expect(adjusted({ metric, basis: 'Adjusted', measurementScope: 'macro' })).toBe(false)
  expect(adjusted({ metric: 'adjusted:eps', basis: '조정' })).toBe(true)
  expect(adjusted({ metric: 'eps', basis: 'Non-GAAP' })).toBe(true)
})
