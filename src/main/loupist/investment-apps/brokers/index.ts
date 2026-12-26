import { INVESTMENT_APPS } from '../../../../shared/loupist/investment-apps'
import type { Context, Order } from '../types'
import type { Operation } from './broker'
import { bithumb, upbit } from './exchanges'
import { kis } from './kis'
import { kiwoom } from './kiwoom'
import { toss } from './toss'

const drivers = { kis, kiwoom, toss, bithumb, upbit }

function brokerApp(ctx: Context) {
  const app = INVESTMENT_APPS.find((candidate) => candidate.id === ctx.id)
  if (
    !app?.orders ||
    !(ctx.environment === 'live' || (ctx.environment === 'paper' && app.trading === 'both'))
  ) {
    throw new Error('Unsupported broker or environment.')
  }
  return app
}

function run(ctx: Context, operation: Operation): Promise<unknown> {
  const { broker } = brokerApp(ctx)
  return drivers[broker.driver](ctx, operation)
}

export async function quote(ctx: Context, symbol: string): Promise<unknown> {
  return run(ctx, { kind: 'quote', symbol })
}

export async function balance(ctx: Context): Promise<unknown> {
  return run(ctx, { kind: 'balance' })
}

export async function verify(ctx: Context): Promise<void> {
  const { broker, fields } = brokerApp(ctx)
  const account = fields.find((field) => field.account)
  const publicOnly = account ? !ctx.fields[account.key] : !Object.values(ctx.fields).some(Boolean)
  await (publicOnly ? quote(ctx, broker.probeSymbol) : balance(ctx))
}

export async function place(ctx: Context, order: Order): Promise<unknown> {
  return run(ctx, { kind: 'order', order })
}
