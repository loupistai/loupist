import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
import { place } from './brokers'
import type { Context, Order } from './types'
import type { Connection } from './index'

export class OrderDenied extends Error {}

export async function submitOrder(
  c: Connection,
  ctx: Context,
  order: Order,
  signal: AbortSignal,
  grantActive?: () => Promise<boolean>
): Promise<unknown> {
  if (!c.orders || !c.app.orders || c.environment !== ctx.environment || c.app.id !== ctx.id) {
    throw new OrderDenied()
  }
  lifecycle.assertOpen()
  const release = lifecycle.register({
    inspect: () => [{ severity: 'hard-safety', code: 'order-submit' }]
  })
  try {
    const check = async () => {
      if (!(await grantActive?.()) || (c.environment === 'paper' && c.app.trading !== 'both')) {
        throw new OrderDenied()
      }
      signal.throwIfAborted()
    }
    await check()
    return await place(
      {
        ...ctx,
        request: async (url, init) => {
          await check()
          return ctx.request(url, init)
        }
      },
      order
    )
  } finally {
    release()
  }
}
