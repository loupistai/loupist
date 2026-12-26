import { expect, it } from 'vitest'
import { INVESTMENT_APPS } from '../../../shared/loupist/investment-apps'
import { connection } from './index'
import { adapterTools } from './server'
import type { Context } from './types'

it('parses quote and order symbols by market without granting a driver to an unregistered connector', async () => {
  const exchange = INVESTMENT_APPS.find((app) => app.id === 'upbit')
  if (!exchange?.orders) {
    throw new Error('Expected a broker')
  }
  const app = {
    ...exchange,
    id: 'example',
    region: 'global' as const,
    broker: {
      ...exchange.broker,
      currency: 'EUR',
      quoteSymbol: /^EUR-[A-Z0-9]{1,12}$/,
      orderSymbol: /^EUR-[A-Z]{2,6}$/,
      amount: /^[1-9]\d*(?:\.\d{1,2})?$/
    }
  }
  const ctx: Context = {
    id: app.id,
    environment: 'live',
    fields: { UPBIT_ACCESS_KEY: 'example', UPBIT_SECRET_KEY: 'secret' },
    request: async () => {
      throw new Error('Unexpected network access')
    },
    protect: () => {}
  }
  const tools = adapterTools(connection(app, 'live', true), ctx, new AbortController().signal)
  const quote = tools.find((tool) => tool.name === 'quote')
  const order = tools.find((tool) => tool.name === 'limit_order')
  if (!quote || !order) {
    throw new Error('Expected quote and order tools')
  }
  expect(quote.schema.parse({ symbol: ' eur-01a ' })).toEqual({ symbol: 'EUR-01A' })
  await expect(quote.run({ symbol: 'EUR-01A' })).rejects.toThrow('Unsupported broker')
  const input = { symbol: 'EUR-BTC', quantity: '1.05', price: '50', side: 'buy' }
  expect(order.schema.parse(input)).toEqual(input)
  for (const change of [{ symbol: 'EUR-01A' }, { symbol: 'KRW-BTC' }, { price: '1.001' }]) {
    expect(order.schema.safeParse({ ...input, ...change }).success).toBe(false)
  }
})
