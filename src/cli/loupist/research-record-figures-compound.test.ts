import { expect, it } from 'vitest'
import { quoteMatchesFigure } from './research-record-figures'

it('accepts exact compound Asian myriad amounts and rejects partial or rounded claims', () => {
  const ko =
    'SK하이닉스는 2025년 1분기 매출 17조 6,391억 원, 영업이익 7조 4,405억 원, 순이익 8조 1,082억 원을 기록했다.'
  expect(
    quoteMatchesFigure(ko, {
      value: '176391',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko',
      scale: '억'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(ko, {
      value: '17.6391',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko',
      scale: '조'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(ko, {
      value: '17639100000000',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(ko, {
      value: '74405',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko',
      scale: '억'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(ko, {
      value: '81082',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko',
      scale: '억'
    })
  ).toBe(true)
  for (const bad of [
    { value: '17', unit: 'KRW', currency: 'KRW', lang: 'ko', scale: '조' },
    { value: '6391', unit: 'KRW', currency: 'KRW', lang: 'ko', scale: '억' },
    { value: '17.6', unit: 'KRW', currency: 'KRW', lang: 'ko', scale: '조' },
    { value: '-17.6391', unit: 'KRW', currency: 'KRW', lang: 'ko', scale: '조' },
    { value: '17.6391', unit: 'USD', currency: 'USD', lang: 'ko', scale: '조' }
  ]) {
    expect(quoteMatchesFigure(ko, bad)).toBe(false)
  }

  const koLoss = '영업손실 (1조 2,000억 원)'
  expect(
    quoteMatchesFigure(koLoss, {
      value: '-1.2',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko',
      scale: '조'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(koLoss, {
      value: '-12000',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko',
      scale: '억'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(koLoss, {
      value: '1.2',
      unit: 'KRW',
      currency: 'KRW',
      lang: 'ko',
      scale: '조'
    })
  ).toBe(false)

  const ja = '売上高は3兆5,000億円となった。'
  expect(
    quoteMatchesFigure(ja, { value: '3.5', unit: 'JPY', currency: 'JPY', lang: 'ja', scale: '兆' })
  ).toBe(true)
  expect(
    quoteMatchesFigure(ja, {
      value: '35000',
      unit: 'JPY',
      currency: 'JPY',
      lang: 'ja',
      scale: '億'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(ja, { value: '3500000000000', unit: 'JPY', currency: 'JPY', lang: 'ja' })
  ).toBe(true)
  expect(
    quoteMatchesFigure(ja, { value: '3', unit: 'JPY', currency: 'JPY', lang: 'ja', scale: '兆' })
  ).toBe(false)
  expect(
    quoteMatchesFigure(ja, {
      value: '5000',
      unit: 'JPY',
      currency: 'JPY',
      lang: 'ja',
      scale: '億'
    })
  ).toBe(false)
  expect(
    quoteMatchesFigure(ja, { value: '3.5', unit: 'KRW', currency: 'KRW', lang: 'ja', scale: '兆' })
  ).toBe(false)

  const zh = '营收达到1,200亿元，净利润为1亿5,000万元。'
  expect(
    quoteMatchesFigure(zh, {
      value: '1200',
      unit: 'CNY',
      currency: 'CNY',
      lang: 'zh-Hans',
      scale: '亿'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(zh, {
      value: '1.5',
      unit: 'CNY',
      currency: 'CNY',
      lang: 'zh-Hans',
      scale: '亿'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(zh, {
      value: '15000',
      unit: 'CNY',
      currency: 'CNY',
      lang: 'zh-Hans',
      scale: '万'
    })
  ).toBe(true)
  expect(
    quoteMatchesFigure(zh, {
      value: '1',
      unit: 'CNY',
      currency: 'CNY',
      lang: 'zh-Hans',
      scale: '亿'
    })
  ).toBe(false)
  expect(
    quoteMatchesFigure(zh, {
      value: '5000',
      unit: 'CNY',
      currency: 'CNY',
      lang: 'zh-Hans',
      scale: '万'
    })
  ).toBe(false)
})
