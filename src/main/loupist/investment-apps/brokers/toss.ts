import { randomUUID } from 'node:crypto'
import { isResponseObject, QuoteUnavailable, type Context } from '../types'
import { receipt, response, type Operation } from './broker'
import { authorize } from './tokens'

const origin = 'https://openapi.tossinvest.com'

export async function toss(ctx: Context, operation: Operation): Promise<unknown> {
  const {
    TOSS_CLIENT_ID: clientId,
    TOSS_CLIENT_SECRET: clientSecret,
    TOSS_ACCOUNT: account
  } = ctx.fields
  if (operation.kind !== 'quote' && !/^[1-9][0-9]{0,15}$/.test(account)) {
    throw new Error('Check the Toss account sequence number.')
  }
  const request = await authorize(ctx, `${origin}/oauth2/token`, clientId, clientSecret, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret
    }).toString()
  })
  const headers = { 'X-Tossinvest-Account': account }
  const base = `${origin}/api/v1/`
  if (operation.kind === 'order') {
    const { symbol, quantity, price, side } = operation.order
    const data = await request(`${base}orders`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientOrderId: randomUUID(),
        symbol,
        side: side.toUpperCase(),
        orderType: 'LIMIT',
        quantity,
        price
      })
    })
    return receipt(response(data.result).orderId)
  }
  const path =
    operation.kind === 'balance'
      ? 'holdings'
      : `prices?symbols=${encodeURIComponent(operation.symbol)}`
  const data = await request(base + path, operation.kind === 'balance' ? { headers } : {})
  if (!data.result) {
    throw new Error('Toss rejected the request.')
  }
  if (operation.kind === 'quote') {
    const matches =
      Array.isArray(data.result) &&
      data.result.filter(
        (row) => isResponseObject(row) && row.symbol === operation.symbol && row.currency === 'KRW'
      )
    if (!matches || !matches.length) {
      throw new QuoteUnavailable('Toss returned no matching KRX quote. Check the symbol.')
    }
    return matches
  }
  return data.result
}
