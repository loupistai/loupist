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

it('binds multilingual table headers to the exact scale, currency and unit', () => {
  for (const [lang, quote, scale, currency] of [
    ['fr', 'Chiffre d’affaires en millions d’euros | 12', 'million', 'EUR'],
    ['es', 'Ingresos en mil millones de euros | 12', 'mil millones', 'EUR'],
    ['de', 'Umsatz in Mio. EUR | 12', 'Mio.', 'EUR'],
    ['ko', '단위: 백만 원 | 매출 12', '백만', 'KRW'],
    ['ja', '単位：百万円 | 売上 12', '百万', 'JPY'],
    ['zh-CN', '单位：百万美元 | 收入 12', '百万', 'USD'],
    ['zh-TW', '單位：百萬美元 | 收入 12', '百萬', 'USD']
  ]) {
    const row = { value: '12', unit: currency, currency, lang, scale }
    expect(quoteMatchesFigure(quote, row), quote).toBe(true)
    expect(quoteMatchesFigure(quote, { ...row, unit: 'GBP', currency: 'GBP' }), quote).toBe(false)
    expect(quoteMatchesFigure(quote, { ...row, scale: undefined }), quote).toBe(false)
  }
  const shares = { lang: 'es', scale: 'millón', unit: 'acciones', value: '12' }
  expect(quoteMatchesFigure('en millones de acciones | 12', shares)).toBe(true)
  expect(
    quoteMatchesFigure('en millones de acciones | 12', { ...shares, unit: 'EUR', currency: 'EUR' })
  ).toBe(false)
  expect(quoteMatchesFigure('RéfÉ12', { value: '12', unit: 'shares' })).toBe(false)
})
