// A paired desktop/web client's call naming a host, through the desktop's real socket handler,
// registry and dispatcher: relayed only to this desktop's own WSL hosts, only for methods this
// desktop registers and would let the client run, and never pairing or desktop control.
import '../dispatch/testing/unused-default-rpc-methods.test-fixture'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { DesktopPushService } from '../../push/desktop-push-service'
import { OrcaRuntimeService } from '../../orca-runtime'
import { defineMethod } from '../core'
import type { AuthenticatedMobileSocket } from '../mobile/mobile-socket-wiring'
import { STATUS_METHODS } from '../methods/host-management/status'
import { BOT_METHODS } from '../methods/bots'
import { CLIENT_EVENT_METHODS } from '../methods/client-events/client-events'
import { runtimeClientRelayCapabilities } from './runtime-client-relay-dispatch'
import { DEVICE_REGISTRY_FILENAME } from './pairing/mobile-pairing-files'
import { createOwnerPairingOffer } from './pairing/pairing-offer-requests'
import { PAIRED_DESKTOP_MOBILE_OFFER_RUNTIME_CAPABILITY } from '../../../../shared/remote-runtime/pairing/paired-desktop-mobile-offer-contract'
import { callerScopeOf, devicePrincipalOf } from './pairing/device-principal'
import type { DeviceEntry } from './pairing/device-entry'
import { OrcaRuntimeRpcServer } from './runtime-rpc'

const method = (name: string, permission: 'workspace' | 'pairing-admin' | 'desktop-control') =>
  defineMethod({
    name,
    permission,
    share: 'not-shared',
    params: null,
    handler: () => ({ ranHere: true })
  })

const methods = [
  ...STATUS_METHODS,
  ...BOT_METHODS,
  ...CLIENT_EVENT_METHODS,
  method('test.workspace', 'workspace'),
  method('test.pairingAdmin', 'pairing-admin'),
  method('test.desktopControl', 'desktop-control'),
  method('pairing.test', 'workspace'),
  method('mobileRelay.test', 'workspace'),
  defineMethod({
    name: 'settings.update',
    permission: 'settings-write',
    share: 'not-shared',
    params: null,
    handler: () => ({ ranHere: true })
  })
]

const StatusCapabilities = z.object({ capabilities: z.array(z.string()) })
const OWN_WSL = 'runtime:wsl-ubuntu'
const OTHER_SERVER = 'runtime:paired-mac'

const legacyPhone: DeviceEntry = {
  scope: 'mobile',
  deviceId: 'old-phone',
  name: 'Phone',
  token: 'legacy-token',
  pairedAt: 1,
  lastSeenAt: 2
}

function desktop(options: { relays?: boolean } = {}) {
  const userDataPath = mkdtempSync(join(tmpdir(), 'runtime-client-relay-'))
  writeFileSync(join(userDataPath, DEVICE_REGISTRY_FILENAME), JSON.stringify([legacyPhone]))
  const runtime = new OrcaRuntimeService()
  const server = new OrcaRuntimeRpcServer({
    runtime,
    methods,
    userDataPath
  })
  server['loadPairingIdentity']()
  const registry = server['deviceRegistry']!
  const forward = vi.fn()
  const isOwnWslHost = vi.fn(async (environmentId: string) => environmentId === 'wsl-ubuntu')
  if (options.relays !== false) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: admission reads only these members of the relay.
    server['mobileDesktopRelay'] = {
      runtimeHosts: { owns: isOwnWslHost },
      binaryLanes: { expect: () => () => {} },
      forward,
      localRequestFor: () => null,
      forwardClientCapabilities: () => {},
      phonesChanged: () => {}
    } as never
  }
  const socketOf = (row: DeviceEntry & { token?: string }, browser: boolean) =>
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only these fields of a signed-in socket.
    ({
      connectionId: `socket-${row.deviceId}`,
      device: { ...devicePrincipalOf(row), deviceToken: row.token },
      transcriptHashB64: null,
      clientCapabilities: [],
      // A browser tab's WebSocket upgrade carries an Origin; the desktop app's does not.
      transport: { transport: 'direct', ...(browser ? { hasUpgradeOrigin: true } : {}) }
    }) as unknown as AuthenticatedMobileSocket
  const call = async (
    row: DeviceEntry & { token?: string },
    name: string,
    executionHost?: unknown,
    encrypted = true,
    browser = false,
    params?: unknown
  ) => {
    const replies: {
      ok: boolean
      result?: unknown
      error?: { code: string }
    }[] = []
    await server['handleWebSocketMessage'](
      JSON.stringify({
        id: `${name}-${randomUUID()}`,
        method: name,
        ...(executionHost === undefined ? {} : { executionHost }),
        ...(params === undefined ? {} : { params })
      }),
      (reply: string) => void replies.push(JSON.parse(reply)),
      () => true,
      undefined,
      undefined,
      encrypted ? null : (row.token ?? null),
      encrypted ? socketOf(row, browser) : undefined
    )
    // An old phone cannot authenticate. Exercise its dispatcher permissions below that boundary too.
    if (row.scope === 'mobile') {
      expect(replies).toMatchObject([{ ok: false, error: { code: 'unauthorized' } }])
      expect(forward).not.toHaveBeenCalled()
      replies.length = 0
      const socket = socketOf(row, browser)
      await server['dispatchForDevice'](
        { id: randomUUID(), method: name, authToken: '', executionHost, params },
        (reply) => replies.push(JSON.parse(reply)),
        () => true,
        undefined,
        socket,
        {
          deviceId: row.deviceId,
          parentDeviceId: row.parentDeviceId,
          scope: row.scope,
          principal: devicePrincipalOf(row),
          callerScope: callerScopeOf(row),
          connectionCapabilities: runtimeClientRelayCapabilities(
            row,
            socket,
            server['mobileDesktopRelay']
          )
        }
      )
    }
    return replies.at(-1)
  }
  return { server, runtime, registry, forward, isOwnWslHost, call }
}

type Outcome = 'relayed' | 'ran-here' | `refused:${string}`

function outcomeOf(
  reply: { ok: boolean; result?: unknown; error?: { code: string } } | undefined,
  forward: ReturnType<typeof vi.fn>
): Outcome {
  if (forward.mock.calls.length > 0) {
    return 'relayed'
  }
  if (reply?.ok) {
    return 'ran-here'
  }
  return `refused:${reply?.error?.code ?? 'no-reply'}`
}

describe('relay admission for paired clients', () => {
  it('provides no push service or phone share credential even with a loaded host identity', async () => {
    const { runtime, server } = desktop()
    expect(server.getE2EEKeypair()).not.toBeNull()
    expect(server.getDeviceRegistry()?.getDevice(legacyPhone.deviceId)?.scope).toBe('mobile')
    expect(server.isRelayClientDevice(legacyPhone.deviceId)).toBe(false)
    expect(server.getDeviceRegistry()?.setPushRegistration(legacyPhone.deviceId, null)).toBe(false)
    expect(
      DesktopPushService.create({
        runtime,
        runtimeRpc: server,
        gatewayUrl: 'https://push.example.invalid'
      })
    ).toBeNull()
    const shares = server.getBotShareDevices()!
    await expect(
      shares.add({
        scope: 'mobile',
        botId: 'bot',
        accountId: 'teammate',
        devicePublicKeyB64: Buffer.alloc(32, 1).toString('base64')
      })
    ).rejects.toThrow('Mobile companion access is disabled')
  })

  it('refuses phone offers and mixed delegation before exposing a listener or writing any grants', async () => {
    const { server, registry, call } = desktop()
    const parent = registry.addDevice('Laptop', 'runtime')
    const before = registry.listDevices()
    const lookup = vi.fn(async () => null)
    const expose = vi.spyOn(server, 'ensureNetworkExposure')
    expect(() => server.createPairingOffer({ scope: 'mobile' })).toThrow(
      'Mobile companion access is disabled'
    )
    await expect(server.createMobilePairingOffer({})).rejects.toThrow(
      'Mobile companion access is disabled'
    )
    await expect(
      createOwnerPairingOffer(server, { scope: 'mobile', relay: true }, lookup)
    ).rejects.toThrow('Mobile companion access is disabled')
    expect(lookup).not.toHaveBeenCalled()
    expect(expose).not.toHaveBeenCalled()
    expect(server['pairedDesktopMobileOffers'](parent, undefined)).toBeUndefined()
    expect(() => registry.addDevice('Phone', 'mobile')).toThrow(
      'Mobile companion access is disabled'
    )
    expect(() => registry.getOrCreatePendingDevice('Phone')).toThrow(
      'Mobile companion access is disabled'
    )
    expect(() => registry.rotatePendingDevice('Phone')).toThrow(
      'Mobile companion access is disabled'
    )
    const mixed = [
      { phoneKey: 'desktop', name: 'Desktop', scope: 'runtime' },
      { phoneKey: 'phone', name: 'Phone' }
    ] as const
    expect(() => registry.upsertDelegatedMobileDevices(parent, mixed)).toThrow(
      'Mobile companion access is disabled'
    )
    expect(() => server['syncDelegatedMobileDevices'](parent.deviceId, mixed)).toThrow(
      'Mobile companion access is disabled'
    )
    expect(registry.listDevices()).toEqual(before)
    expect(registry.listPendingDevices('mobile')).toEqual([])
    const status = await call(parent, 'status.get')
    expect(StatusCapabilities.parse(status?.result).capabilities).not.toContain(
      PAIRED_DESKTOP_MOBILE_OFFER_RUNTIME_CAPABILITY
    )
  })

  // scope × method class × host ownership
  it.each([
    // A directly paired desktop/web client.
    ['runtime', 'test.workspace', OWN_WSL, 'relayed'],
    ['runtime', 'test.workspace', OTHER_SERVER, 'refused:forbidden'],
    ['runtime', 'test.workspace', 'local', 'ran-here'],
    ['runtime', 'test.workspace', 42, 'refused:invalid_argument'],
    ['runtime', 'test.unregistered', OWN_WSL, 'refused:forbidden'],
    ['runtime', 'test.pairingAdmin', OWN_WSL, 'refused:forbidden'],
    ['runtime', 'test.desktopControl', OWN_WSL, 'refused:forbidden'],
    ['runtime', 'pairing.test', OWN_WSL, 'refused:forbidden'],
    ['runtime', 'mobileRelay.test', OWN_WSL, 'refused:forbidden'],
    // Granted desktop control here still never carries it to a host.
    ['runtime+desktop-control', 'test.desktopControl', OWN_WSL, 'refused:forbidden'],
    ['runtime+desktop-control', 'test.workspace', OWN_WSL, 'relayed'],
    // A runtime child relayed in from elsewhere never chains on.
    ['runtime-child', 'test.workspace', OWN_WSL, 'refused:forbidden'],
    // Phones keep their own path: not on the phone table means never relayed.
    ['mobile', 'test.workspace', OWN_WSL, 'refused:forbidden'],
    ['mobile', 'pairing.test', OWN_WSL, 'refused:forbidden']
  ] as const)('%s calling %s on %s is %s', async (scope, name, executionHost, expected) => {
    const { registry, forward, call } = desktop()
    const parent = registry.addDevice('Laptop', 'runtime')
    const row =
      scope === 'mobile'
        ? legacyPhone
        : scope === 'runtime-child'
          ? registry.upsertDelegatedMobileDevices(parent, [
              { phoneKey: 'k', name: 'Child', scope: 'runtime' }
            ])[0]!
          : scope === 'runtime+desktop-control'
            ? registry.addDevice('Granted', 'runtime', 'network', ['desktop-control'])
            : parent
    const outcome = outcomeOf(await call(row, name, executionHost), forward)
    expect(outcome).toBe(expected)
    if (expected === 'relayed') {
      expect(forward.mock.calls[0]![0]).toMatchObject({
        delegatedScope: 'runtime',
        deviceId: row.deviceId
      })
      expect(forward.mock.calls[0]![1]).toBe('wsl-ubuntu')
    }
  })

  it('never relays a token-only socket, or from a desktop that does not relay', async () => {
    const plain = desktop()
    const laptop = plain.registry.addDevice('Laptop', 'runtime')
    expect(
      outcomeOf(await plain.call(laptop, 'test.workspace', OWN_WSL, false), plain.forward)
    ).toBe('refused:remote_runtime_unavailable')
    const noRelay = desktop({ relays: false })
    const other = noRelay.registry.addDevice('Laptop', 'runtime')
    expect(outcomeOf(await noRelay.call(other, 'test.workspace', OWN_WSL), noRelay.forward)).toBe(
      'refused:remote_runtime_unavailable'
    )
  })
})

// A paired client lists a WSL host's bots and follows its events through the same admission as
// its workspaces: only this desktop's own WSL host, only from a directly paired client.
describe('bot calls a paired client names a host for', () => {
  it.each([
    ['bots.list', OWN_WSL, 'runtime', 'relayed'],
    ['runtime.clientEvents.subscribe', OWN_WSL, 'runtime', 'relayed'],
    ['bots.list', OTHER_SERVER, 'runtime', 'refused:forbidden'],
    ['runtime.clientEvents.subscribe', OTHER_SERVER, 'runtime', 'refused:forbidden'],
    ['bots.list', OWN_WSL, 'runtime-child', 'refused:forbidden']
  ] as const)('%s on %s from a %s client is %s', async (name, host, scope, expected) => {
    const { registry, forward, call } = desktop()
    const parent = registry.addDevice('Laptop', 'runtime')
    const row =
      scope === 'runtime-child'
        ? registry.upsertDelegatedMobileDevices(parent, [
            { phoneKey: 'k', name: 'Child', scope: 'runtime' }
          ])[0]!
        : parent
    expect(outcomeOf(await call(row, name, host), forward)).toBe(expected)
  })
})
