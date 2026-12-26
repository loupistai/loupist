import type { QueuedMessageTestRig } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'

export async function drainOwnerSession({ host }: QueuedMessageTestRig, sessionId: string) {
  const { lifetime, clientDelivery } = host.collaboratorsForTests()
  await host.serialize(sessionId, () =>
    lifetime.stopAgent(sessionId, { cause: 'evict', quit: 'quit' })
  )
  // Join the status projection while its journal is still live, then flush the resulting writes.
  await clientDelivery.publishStatus(sessionId)
  await host.drainStatusWrites()
}
