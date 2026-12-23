import { createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import type { Context, Order } from '../types'
import { balance, place, quote, verify } from './index'

const stock: Order = { symbol: '005930', side: 'buy', quantity: '2', price: '70000' }
const kisFields = { KIS_APP_KEY: 'app', KIS_APP_SECRET: 'secret', KIS_ACCOUNT: '0123456701' }

it.each(['kis', 'kiwoom'])(
  'blocks %s balances and orders without an account before authorization',
  async (id) => {
    const ctx: Context = {
      id,
      environment: 'live',
      fields:
        id === 'kis'
          ? { KIS_APP_KEY: 'quotes', KIS_APP_SECRET: 'secret' }
          : { KIWOOM_APP_KEY: 'quotes', KIWOOM_SECRET_KEY: 'secret' },
      protect: () => {},
      request: async () => {
        throw new Error('Unexpected broker request')
      }
    }
    await expect(balance(ctx)).rejects.toThrow(/account number/i)
    await expect(place(ctx, stock)).rejects.toThrow(/account number/i)
  }
)

it('coalesces concurrent KIS grants by credentials and environment, then cools down on rejection', async () => {
  const ctx: Context = {
    id: 'kis',
    environment: 'paper',
    fields: kisFields,
    protect: () => {},
    request: async (url, init) => {
      const { origin, pathname } = new URL(url)
      if (pathname === '/oauth2/tokenP') {
        return {
          access_token: origin.includes('openapivts') ? 'sandbox' : 'production',
          expires_in: 3600
        }
      }
      if (pathname.endsWith('/order-cash')) {
        throw new Error('Unauthorized')
      }
      return {
        rt_cd: '0',
        output: { paper: new Headers(init?.headers).get('Authorization') === 'Bearer sandbox' }
      }
    }
  }
  const other = { ...ctx, environment: 'live' as const }
  await expect(
    Promise.all([
      quote(ctx, stock.symbol),
      quote({ ...ctx }, stock.symbol),
      quote(other, stock.symbol)
    ])
  ).resolves.toEqual([{ paper: true }, { paper: true }, { paper: false }])
  await expect(
    quote({ ...ctx, fields: { ...kisFields, KIS_APP_SECRET: 'changed' } }, stock.symbol)
  ).rejects.toThrow('EGW00133')
  await expect(place(ctx, stock)).rejects.toThrow('Unauthorized')
  await expect(verify(ctx)).rejects.toThrow('EGW00133')
  await expect(quote(other, stock.symbol)).resolves.toEqual({ paper: false })
})

it('refuses a Kiwoom order when the token belongs to another account', async () => {
  const ctx: Context = {
    id: 'kiwoom',
    environment: 'live',
    fields: { KIWOOM_APP_KEY: 'app', KIWOOM_SECRET_KEY: 'secret', KIWOOM_ACCOUNT: '1234567890' },
    protect: () => {},
    request: async (url) => {
      if (url.endsWith('/oauth2/token')) {
        return { token: 'token', expires_in: 3600 }
      }
      if (url.endsWith('/acnt')) {
        return { return_code: 0, acctNo: '0123456789' }
      }
      return { return_code: 0, ord_no: 'sent' }
    }
  }
  await expect(place(ctx, stock)).rejects.toThrow('account linked')
  await expect(
    place({ ...ctx, fields: { ...ctx.fields, KIWOOM_ACCOUNT: '0123456789' } }, stock)
  ).resolves.toEqual({ orderId: 'sent' })
})

it.each(['upbit', 'bithumb'])(
  'authenticates %s limit orders with a fresh nonce and a digest of the exact submitted parameters',
  async (id) => {
    const bithumb = id === 'bithumb'
    const nonces = new Set<string>()
    const ctx: Context = {
      id,
      environment: 'live',
      fields: {
        [`${id.toUpperCase()}_ACCESS_KEY`]: 'access',
        [`${id.toUpperCase()}_SECRET_KEY`]: 'secret'
      },
      protect: () => {},
      request: async (url, init) => {
        const header = new Headers(init?.headers).get('Authorization')
        if (url.includes('/ticker?')) {
          return [{ authenticated: !!header }]
        }
        const [head, payload, signature] = (header ?? '').slice(7).split('.')
        expect(
          createHmac(bithumb ? 'sha256' : 'sha512', 'secret')
            .update(`${head}.${payload}`)
            .digest('base64url')
        ).toBe(signature)
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
        nonces.add(claims.nonce)
        expect(claims.query_hash).toBe(
          bithumb
            ? '81d093be0c0b58f372c30ffb1a3db2a67bae6cd65dcc19f8c43c15b958bed05a6cd0ea8f5bb8410e2bc6578f1d1b900b4a19ff2ed18a2e0666bb02d6e5b3607d'
            : 'cc03c996551975856e7c15ee6a0edb5380b022c21466309f6e1a8f49eadb8b31447bfbb7323f896dd08d21bf4e45aef2e32d63e82cb5027c4d9c13dce048877f'
        )
        expect(JSON.parse(String(init?.body))).toEqual({
          market: 'KRW-BTC',
          side: 'ask',
          volume: '0.002',
          price: '70000000',
          [bithumb ? 'order_type' : 'ord_type']: 'limit'
        })
        return { order_id: 'b', uuid: 'u' }
      }
    }
    const order: Order = { symbol: 'KRW-BTC', side: 'sell', quantity: '0.002', price: '70000000' }
    await expect(quote(ctx, order.symbol)).resolves.toEqual([{ authenticated: false }])
    await expect(balance({ ...ctx, fields: {} })).rejects.toThrow()
    await expect(place({ ...ctx, environment: 'paper' }, order)).rejects.toThrow()
    await place(ctx, order)
    await place(ctx, order)
    expect(nonces.size).toBe(2)
  }
)
