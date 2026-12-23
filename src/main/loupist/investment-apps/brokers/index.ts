import type { Context, Order } from '../types'
import type { Operation } from './broker'
import { exchange } from './exchanges'
import { kis } from './kis'
import { kiwoom } from './kiwoom'
import { toss } from './toss'

function run(ctx: Context, operation: Operation): Promise<unknown> {
  if (
    (ctx.environment === 'paper' && (ctx.id === 'kis' || ctx.id === 'kiwoom')) ||
    ctx.environment === 'live'
  ) {
    switch (ctx.id) {
      case 'kis':
        return kis(ctx, operation)
      case 'kiwoom':
        return kiwoom(ctx, operation)
      case 'toss':
        return toss(ctx, operation)
      case 'upbit':
      case 'bithumb':
        return exchange(ctx, operation)
    }
  }
  throw new Error('Unsupported broker or environment.')
}

export async function quote(ctx: Context, symbol: string): Promise<unknown> {
  return run(ctx, { kind: 'quote', symbol })
}

export async function balance(ctx: Context): Promise<unknown> {
  return run(ctx, { kind: 'balance' })
}

export async function verify(ctx: Context): Promise<void> {
  if (
    (ctx.id === 'kis' && !ctx.fields.KIS_ACCOUNT) ||
    (ctx.id === 'kiwoom' && !ctx.fields.KIWOOM_ACCOUNT) ||
    (ctx.id === 'toss' && !ctx.fields.TOSS_ACCOUNT)
  ) {
    await quote(ctx, '005930')
    return
  }
  const publicOnly =
    (ctx.id === 'upbit' || ctx.id === 'bithumb') && !Object.values(ctx.fields).some(Boolean)
  await (publicOnly ? quote(ctx, 'KRW-BTC') : balance(ctx))
}

export async function place(ctx: Context, order: Order): Promise<unknown> {
  return run(ctx, { kind: 'order', order })
}
