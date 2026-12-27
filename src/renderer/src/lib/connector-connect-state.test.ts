// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import {
  cancelConnectorConnect,
  connectAnotherAccount,
  redeemConnectorLink,
  startConnectorConnect
} from './connector-connect-state'
import { tripOf } from './connector-connect-store'
import { connectorReturnHost, rememberConnectorReturnHost } from './connector-return-host'

it('keeps a saved hosted sign-in inert across local and paired connector requests', async () => {
  const route = {
    hostId: 'runtime:server',
    pairingRevision: 4,
    expiresAt: Date.UTC(2100, 0, 1)
  } as const
  rememberConnectorReturnHost('github', route)
  try {
    for (const host of ['local', route.hostId] as const) {
      await startConnectorConnect(host, 'github', { destination: 'regular' })
      await connectAnotherAccount(host, 'github', () => {
        throw new Error('Disabled account switching must not unlink an account')
      })
      cancelConnectorConnect(host, 'github')
    }
    expect((await redeemConnectorLink('github', 'x'.repeat(43))).ok).toBe(false)
    expect(connectorReturnHost('github')).toEqual(route)
    expect(tripOf('local', 'github').latest).toBe(0)
    expect(tripOf(route.hostId, 'github').latest).toBe(0)
  } finally {
    localStorage.removeItem('orca.bots.connectorReturn.v1.github')
  }
})
