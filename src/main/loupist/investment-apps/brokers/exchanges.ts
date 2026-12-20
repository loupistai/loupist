import { createHash, createHmac, randomUUID } from 'node:crypto'
import type { Context } from '../types'
import { credentials, receipt, response, type Operation } from './broker'

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signedToken(ctx: Context, params?: Record<string, string>): string {
  const bithumb = ctx.id === 'bithumb'
  const access = bithumb ? ctx.fields.BITHUMB_ACCESS_KEY : ctx.fields.UPBIT_ACCESS_KEY
  const secret = bithumb ? ctx.fields.BITHUMB_SECRET_KEY : ctx.fields.UPBIT_SECRET_KEY
  credentials(access, secret)
  const header = encode({ alg: bithumb ? 'HS256' : 'HS512', typ: 'JWT' })
  const payload = encode({
    access_key: access,
    nonce: randomUUID(),
    ...(bithumb && { timestamp: Date.now() }),
    ...(params && {
      query_hash: createHash('sha512').update(new URLSearchParams(params).toString()).digest('hex'),
      query_hash_alg: 'SHA512'
    })
  })
  const unsigned = `${header}.${payload}`
  const signature = createHmac(bithumb ? 'sha256' : 'sha512', secret)
    .update(unsigned)
    .digest('base64url')
  const token = `${unsigned}.${signature}`
  ctx.protect(token)
  return `Bearer ${token}`
}

export async function exchange(ctx: Context, operation: Operation): Promise<unknown> {
  const bithumb = ctx.id === 'bithumb'
  const origin = bithumb ? 'https://api.bithumb.com' : 'https://api.upbit.com'
  if (operation.kind === 'order') {
    const { symbol, quantity, price, side } = operation.order
    const params = {
      market: symbol,
      side: side === 'buy' ? 'bid' : 'ask',
      volume: quantity,
      price,
      [bithumb ? 'order_type' : 'ord_type']: 'limit'
    }
    const data = response(
      await ctx.request(origin + (bithumb ? '/v2/orders' : '/v1/orders'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: signedToken(ctx, params) },
        body: JSON.stringify(params)
      })
    )
    return receipt(bithumb ? data.order_id : data.uuid)
  }
  const result =
    operation.kind === 'quote'
      ? await ctx.request(`${origin}/v1/ticker?markets=${encodeURIComponent(operation.symbol)}`)
      : await ctx.request(`${origin}/v1/accounts`, { headers: { Authorization: signedToken(ctx) } })
  if (!Array.isArray(result) || (operation.kind === 'quote' && !result.length)) {
    throw new Error('Unexpected exchange response.')
  }
  return result
}
