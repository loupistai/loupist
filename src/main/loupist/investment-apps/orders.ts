import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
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

export async function currentOwnerTurn(session: string) {
  const { getStructuredAgentSessionHost } =
    await import('../../native-chat/agent-session-wire/host/structured-agent-session-registry')
  const reads = await getStructuredAgentSessionHost()?.journalReads(session)
  if (!reads) {
    return null
  }
  const { snapshot } = await reads.operationWindow({ latestTurns: 2, turnShape: true })
  return ownerTurn(snapshot.items, snapshot.submissions)
}

export class OrderDenied extends Error {}

export async function submitOrder(
  c: Connection,
  ctx: Context,
  order: Order,
  signal: AbortSignal,
  ownerStillActing?: () => Promise<boolean>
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
      if (!(await ownerStillActing?.()) || (c.environment === 'paper' && !c.app.paper)) {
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
