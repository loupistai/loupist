import { createHash, createHmac, randomUUID } from 'node:crypto'
import type { Context } from '../types'
import { credentials, receipt, response, type Operation } from './broker'

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

type Exchange = {
  origin: string
  access: string
  secret: string
  algorithm: 'HS256' | 'HS512'
  timestamp: boolean
  orderPath: string
  orderType: string
  receiptKey: string
}

function signedToken(ctx: Context, api: Exchange, params?: Record<string, string>): string {
  const access = ctx.fields[api.access]
  const secret = ctx.fields[api.secret]
  credentials(access, secret)
  const header = encode({ alg: api.algorithm, typ: 'JWT' })
  const payload = encode({
    access_key: access,
    nonce: randomUUID(),
    ...(api.timestamp && { timestamp: Date.now() }),
    ...(params && {
      query_hash: createHash('sha512').update(new URLSearchParams(params).toString()).digest('hex'),
      query_hash_alg: 'SHA512'
    })
  })
  const unsigned = `${header}.${payload}`
  const signature = createHmac(api.algorithm === 'HS256' ? 'sha256' : 'sha512', secret)
    .update(unsigned)
    .digest('base64url')
  const token = `${unsigned}.${signature}`
  ctx.protect(token)
  return `Bearer ${token}`
}

function exchange(api: Exchange) {
  return async (ctx: Context, operation: Operation): Promise<unknown> => {
    const { origin } = api
    if (operation.kind === 'order') {
      const { symbol, quantity, price, side } = operation.order
      const params = {
        market: symbol,
        side: side === 'buy' ? 'bid' : 'ask',
        volume: quantity,
        price,
        [api.orderType]: 'limit'
      }
      const data = response(
        await ctx.request(origin + api.orderPath, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: signedToken(ctx, api, params)
          },
          body: JSON.stringify(params)
        })
      )
      return receipt(data[api.receiptKey])
    }
    const result =
      operation.kind === 'quote'
        ? await ctx.request(`${origin}/v1/ticker?markets=${encodeURIComponent(operation.symbol)}`)
        : await ctx.request(`${origin}/v1/accounts`, {
            headers: { Authorization: signedToken(ctx, api) }
          })
    if (!Array.isArray(result) || (operation.kind === 'quote' && !result.length)) {
      throw new Error('Unexpected exchange response.')
    }
    return result
  }
}

export const upbit = exchange({
  origin: 'https://api.upbit.com',
  access: 'UPBIT_ACCESS_KEY',
  secret: 'UPBIT_SECRET_KEY',
  algorithm: 'HS512',
  timestamp: false,
  orderPath: '/v1/orders',
  orderType: 'ord_type',
  receiptKey: 'uuid'
})

export const bithumb = exchange({
  origin: 'https://api.bithumb.com',
  access: 'BITHUMB_ACCESS_KEY',
  secret: 'BITHUMB_SECRET_KEY',
  algorithm: 'HS256',
  timestamp: true,
  orderPath: '/v2/orders',
  orderType: 'order_type',
  receiptKey: 'order_id'
})
