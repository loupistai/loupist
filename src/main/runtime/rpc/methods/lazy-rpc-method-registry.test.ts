import { describe, expect, it } from 'vitest'
import product from '../../../../shared/app-lifecycle/identity/loupist-product.json'
import { BOT_COMPOSIO_METHODS } from './bots-composio'
import { BOT_COMPOSIO_EVENTS_METHODS } from './bots-composio-events'
import { BOT_CONNECT_METHODS } from './bots-connect'
import { BOT_CONNECTOR_OFFER_METHOD } from './bots-connector-offer'
import { BOT_CONNECTORS_METHOD } from './bots-connectors'
import { CONNECTOR_METHODS } from './connectors/connector'
import { CONNECTOR_SLACK_MIRROR_METHODS } from './connectors/connector-slack-mirror'
import { WEBHOOK_METHODS } from './webhooks'
import { eraseRpcMethods, isStreamingMethod } from '../core'
import { ALL_RPC_METHODS } from './rpc-method-registry'
import { DEFAULT_LAZY_RPC_METHOD_GROUPS, EAGER_RPC_METHODS } from './eager-rpc-method-registry'

describe('lazy RPC method registry partition', () => {
  it('partitions ALL_RPC_METHODS across eager and lazy groups with matching routing and streaming metadata', async () => {
    const eagerNames = new Set(eraseRpcMethods(EAGER_RPC_METHODS).map((m) => m.name))
    const allNames = new Set(eraseRpcMethods(ALL_RPC_METHODS).map((m) => m.name))
    const seenLazyNames = new Set<string>()

    for (const group of DEFAULT_LAZY_RPC_METHOD_GROUPS) {
      const loaded = eraseRpcMethods(await group.load())
      const declaredStreaming = new Set(group.streamingNames ?? [])
      for (const method of loaded) {
        expect(eagerNames.has(method.name)).toBe(false)
        expect(seenLazyNames.has(method.name)).toBe(false)
        expect(group.matches(method.name)).toBe(true)
        // LazyRpcMethodLoader picks the first matching group; an earlier prefix must never shadow it.
        expect(DEFAULT_LAZY_RPC_METHOD_GROUPS.find((entry) => entry.matches(method.name))).toBe(
          group
        )
        expect(declaredStreaming.has(method.name)).toBe(isStreamingMethod(method))
        seenLazyNames.add(method.name)
      }
    }

    const union = new Set([...eagerNames, ...seenLazyNames])
    // The parameter catalog also describes methods reserved for hosts with hosted services.
    const hosted = [
      ...CONNECTOR_METHODS,
      ...CONNECTOR_SLACK_MIRROR_METHODS,
      ...BOT_COMPOSIO_METHODS,
      ...BOT_COMPOSIO_EVENTS_METHODS,
      ...BOT_CONNECT_METHODS,
      BOT_CONNECTOR_OFFER_METHOD,
      BOT_CONNECTORS_METHOD,
      ...WEBHOOK_METHODS
    ]
    const disabled = new Set<string>(
      product.hostedServicesEnabled ? [] : hosted.map(({ name }) => name)
    )
    for (const name of disabled) {
      expect(allNames.has(name)).toBe(true)
      expect(union.has(name)).toBe(false)
    }
    expect(new Set([...union, ...disabled])).toEqual(allNames)
  })
})
