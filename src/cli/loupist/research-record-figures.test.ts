import { expect, it } from 'vitest'
import { quoteMatchesFigure, prepareFigures } from './research-record-figures'
it('grounds scaled regional quotes without losing sign or currency checks', () => {
  for (const [lang, quote, scale, currency] of [
    ['ko-KR', '매출은 12억 원이다.', '억', 'KRW'],
    ['en-US', 'Revenue was $12 million.', 'million', 'USD'],
    ['ja-JP', '売上高は12億円', '億', 'JPY']
  ]) {
    const row = { value: '12', unit: currency, currency, lang, scale }
    expect(quoteMatchesFigure(quote, row)).toBe(true)
    expect(quoteMatchesFigure(quote, { ...row, value: '-12' })).toBe(false)
    expect(quoteMatchesFigure(quote, { ...row, unit: 'EUR', currency: 'EUR' })).toBe(false)
    const figure = {
      ...row,
      symbol: 'ABC',
      period: '2025',
      scope: 'US/Canada',
      basis: 'reported',
      metric: 'revenue',
      quote: 1
    }
    expect(
      prepareFigures('id:test', 'req', [figure], [quote], { title: 'Report' })?.input
    ).toContain('US/Canada')
    expect(() =>
      prepareFigures(
        'id:test',
        'req',
        [figure, { ...figure, scope: 'US//CA' }, { ...figure, value: '-12' }],
        [quote],
        { title: 'Report' }
      )
    ).toThrowError(
      expect.objectContaining({
        data: expect.objectContaining({
          writes: 0,
          retryWithRows: [0],
          issues: expect.arrayContaining([
            expect.objectContaining({ path: 'figures.1.scope' }),
            expect.objectContaining({ path: 'figures.2.value' })
          ])
        })
      })
    )
  }
})
