import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
import { createHash } from 'node:crypto'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import { isRootTurnRecord, turnMessages } from '../../bots/bot-turn-messages'
import { personSendsOf, typedInOrcaByOwner } from '../../bots/bot-typed-in-orca'
import { place } from './brokers'
import type { Context, Order } from './types'
import type { Connection } from './index'

export function ownerTurn(
  items: readonly AgentJournalRenderItem[],
  submissions: readonly AgentJournalSubmission[]
): string | null {
  const turn = items.findLast(isRootTurnRecord)
  if (turn?.body.kind !== 'turn' || turn.body.state !== 'running' || !turn.body.userItemId) {
    return null
  }
  const [messages] = turnMessages(items, submissions, [turn])
  const sends = personSendsOf(submissions)
  return messages?.length && messages.every((item) => typedInOrcaByOwner(item, sends))
    ? turn.itemId
    : null
}

async function currentOwnerTurn(session: string) {
  const { getStructuredAgentSessionHost } =
    await import('../../native-chat/agent-session-wire/host/structured-agent-session-registry')
  const reads = await getStructuredAgentSessionHost()?.journalReads(session)
  if (!reads) {
    return null
  }
  const { snapshot } = await reads.operationWindow({ latestTurns: 2, turnShape: true })
  return ownerTurn(snapshot.items, snapshot.submissions)
}

function total(order: Order) {
  const decimals = (text: string) => text.split('.')[1]?.length ?? 0
  const digits = decimals(order.quantity) + decimals(order.price)
  const raw = BigInt(order.quantity.replace('.', '')) * BigInt(order.price.replace('.', ''))
  if (!digits) {
    return raw.toString()
  }
  const padded = raw.toString().padStart(digits + 1, '0')
  return `${padded.slice(0, -digits)}.${padded.slice(-digits)}`.replace(/\.?0+$/, '')
}

function account(ctx: Context) {
  const fields = ctx.fields
  if (ctx.id === 'toss') {
    return `#${fields.TOSS_ACCOUNT}`
  }
  if (ctx.id === 'kis') {
    return fields.KIS_ACCOUNT
  }
  if (ctx.id === 'kiwoom') {
    return fields.KIWOOM_ACCOUNT
  }
  const access = fields.UPBIT_ACCESS_KEY ?? fields.BITHUMB_ACCESS_KEY
  return `#${createHash('sha256').update(access).digest('hex').slice(0, 12)}`
}

export type Review = { broker: string; account: string; notional: string; order: Order }
type Decision = (review: Review, signal: AbortSignal) => Promise<boolean>
let confirm: Decision = async () => false

export function setDesktopOrderReview(review: Decision) {
  confirm = review
}

export class OrderDenied extends Error {}

export async function submitOrder(
  c: Connection,
  ctx: Context,
  order: Order,
  session: string | undefined,
  signal: AbortSignal,
  read = currentOwnerTurn,
  ask = confirm
): Promise<unknown> {
  if (!c.orders || !c.app.orders || c.environment !== ctx.environment || c.app.id !== ctx.id) {
    throw new OrderDenied()
  }
  lifecycle.assertOpen()
  let reviewing = false
  const release = lifecycle.register({
    inspect: () => [{ severity: 'hard-safety', code: reviewing ? 'order-review' : 'order-submit' }]
  })
  try {
    if (c.environment === 'paper' && c.app.paper) {
      signal.throwIfAborted()
      return await place(ctx, order)
    }
    if (!session) {
      throw new OrderDenied()
    }
    reviewing = true
    const turn = await read(session)
    if (
      !turn ||
      !(await ask(
        { broker: c.app.name, account: account(ctx), order, notional: `${total(order)} KRW` },
        signal
      ))
    ) {
      throw new OrderDenied()
    }
    reviewing = false
    const check = async () => {
      if ((await read(session)) !== turn) {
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
