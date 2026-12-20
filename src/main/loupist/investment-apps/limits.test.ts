import { afterEach, expect, it, vi } from 'vitest'
import { INVESTMENT_APPS } from '../../../shared/loupist/investment-apps'
import type { Connection } from './index'
import { limits, RateLimit } from './limits'

function app(id: string): Connection {
  return {
    app: INVESTMENT_APPS.find((candidate) => candidate.id === id)!,
    environment: 'live',
    orders: false,
    url: '',
    oauth: false
  }
}

afterEach(() => vi.useRealTimers())

it('keeps a rolling SEC budget across credentials even at second boundaries', () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const first = limits(app('sec'), { SEC_CONTACT: 'one@example.test' })
  const second = limits(app('sec'), { SEC_CONTACT: 'two@example.test' })
  first.before()
  vi.advanceTimersByTime(999)
  for (let i = 0; i < 9; i++) {
    second.before()
  }
  expect(first.before).toThrow(RateLimit)
  vi.advanceTimersByTime(1)
  first.before()
  expect(second.before).toThrow(RateLimit)
  vi.advanceTimersByTime(999)
  expect(second.before).not.toThrow()
})

it('holds an OpenDART quota per key until midnight in Korea', () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-31T14:59:58.500Z') })
  const dart = (key: string) => limits(app('dart'), { DART_API_KEY: key })
  const quota = { code: 'DAILY_QUOTA', retryAfterSeconds: 2 }
  expect(dart('used').quota).toThrow(expect.objectContaining(quota))
  expect(dart('used').before).toThrow(expect.objectContaining(quota))
  expect(dart('other').before).not.toThrow()
  vi.advanceTimersByTime(1_499)
  expect(dart('used').before).toThrow(RateLimit)
  vi.advanceTimersByTime(1)
  expect(dart('used').before).not.toThrow()
})

it('retains the longest HTTP delay across concurrent responses and respects credential scope', () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00.800Z') })
  const gate = (token: string) => limits(app('alphavantage'), {}, token)
  const refuse = (delay: string) =>
    gate('one').response(new Response(null, { status: 429, headers: { 'Retry-After': delay } }))
  expect(() => refuse('Tue, 01 Dec 2026 00:00:05 GMT')).toThrow(
    expect.objectContaining({ code: 'RATE_LIMIT', retryAfterSeconds: 5 })
  )
  expect(() => refuse('2')).toThrow(RateLimit)
  expect(gate('other').before).not.toThrow()
  vi.advanceTimersByTime(4199)
  expect(gate('one').before).toThrow(expect.objectContaining({ retryAfterSeconds: 1 }))
  vi.advanceTimersByTime(1)
  expect(gate('one').before).not.toThrow()
})
