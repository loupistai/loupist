import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nacl from 'tweetnacl'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { BOTS_SHARE_WORKSPACES_CAPABILITY } from '../../../shared/bot-runtime-capabilities'
import { removeTreeSync } from '../../../shared/file-write/windows-transient-lock-removal'
import { ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES } from '../../../shared/remote-runtime/protocol/electron-remote-runtime-client-capabilities'
import { remoteRuntimeClientCapabilities } from '../../../shared/remote-runtime/remote-runtime-client-capabilities'
import { loadAllRpcMethods } from '../../runtime/rpc/methods/rpc-method-registry'
import type { AuthenticatedMobileSocket } from '../../runtime/rpc/mobile/mobile-socket-wiring'
import { BotShareDeviceStore } from '../../runtime/rpc/server/pairing/bot-share-device-store'
import { bindBotShareDevice } from '../../runtime/rpc/server/pairing/bot-share-offer'
import { botSharePrincipalOf } from '../../runtime/rpc/server/pairing/device-principal'
import { OrcaRuntimeRpcServer } from '../../runtime/rpc/server/runtime-rpc'
import { botSharedWithAccount } from './bot-share-access'
import { O, OTHER, rig, settleTeammateRig, SHARED, TEAMMATE } from './teammate-tabs.test-support'
import { withTeamSharingOn } from './team-sharing-switch.test-fixture'

const ALL_RPC_METHODS = await loadAllRpcMethods()

withTeamSharingOn()
const folders: string[] = []
afterEach(async () => {
  await settleTeammateRig()
  for (const folder of folders.splice(0)) {
    removeTreeSync(folder)
  }
})

const signKey = () => Buffer.from(nacl.sign.keyPair().publicKey).toString('base64')
const boxKey = () => Buffer.from(nacl.box.keyPair().publicKey).toString('base64')
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'loupist-phone-chat-'))
  folders.push(dir)
  return dir
}
const EVERY_CLAIM = remoteRuntimeClientCapabilities([
  ...ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES,
  BOTS_SHARE_WORKSPACES_CAPABILITY
])

function openStore(dir: string) {
  return new BotShareDeviceStore(dir, (grant) =>
    botSharedWithAccount([{ id: TEAMMATE.botId, ...SHARED }], grant)
  )
}

function accountPhone() {
  return { accountId: TEAMMATE.accountId, sessionId: 'rtf_phone', phoneKey: boxKey() }
}

function savedDevices() {
  const dir = tempDir()
  const file = join(dir, 'bot-share-devices.json')
  const computer = {
    ...TEAMMATE,
    scope: 'runtime',
    deviceId: 'computer',
    devicePublicKeyB64: signKey(),
    pairedAt: 1
  }
  const signedIn = {
    ...TEAMMATE,
    scope: 'signed-in-phone',
    deviceId: 'phone',
    devicePublicKeyB64: signKey(),
    accountPhone: accountPhone(),
    pairedAt: 2
  }
  const delegated = {
    ...TEAMMATE,
    scope: 'mobile',
    deviceId: 'delegated-phone',
    devicePublicKeyB64: signKey(),
    parentDeviceId: computer.deviceId,
    shareId: `share-${TEAMMATE.accountId}`,
    pairedAt: 3
  }
  const phones = [signedIn, delegated]
  writeFileSync(file, JSON.stringify({ v: 1, devices: [computer, ...phones] }))
  return { dir, file, computer, phones }
}

const Reply = z.looseObject({
  ok: z.boolean(),
  error: z.looseObject({ code: z.string() }).optional()
})

/** The host after a start: its devices as saved in `userDataPath`, and calls over a signed-in socket. */
function startHost(runtime: Awaited<ReturnType<typeof rig>>['runtime'], userDataPath: string) {
  const devices = runtime.botShareDevices
  const server = new OrcaRuntimeRpcServer({ runtime, userDataPath })
  server['loadPairingIdentity']()
  runtime.botShareDevices = devices
  const store = server.getBotShareDevices()!
  const connect = (
    deviceId: string,
    teammateView?: { accountId: string },
    clientCapabilities = EVERY_CLAIM
  ) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only these fields of a signed-in socket.
    const socket = {
      connectionId: `socket-${randomUUID()}`,
      device: {
        ...botSharePrincipalOf(store.get(deviceId)!),
        ...(teammateView ? { teammateView } : {})
      },
      transcriptHashB64: null,
      clientCapabilities,
      transport: { transport: 'direct' }
    } as unknown as AuthenticatedMobileSocket
    return async (method: string, params: unknown = {}) => {
      const replies: unknown[] = []
      await server['handleWebSocketMessage'](
        JSON.stringify({ id: randomUUID(), method, params }),
        (reply: string) => void replies.push(JSON.parse(reply)),
        () => true,
        undefined,
        undefined,
        null,
        socket
      )
      return Reply.parse(replies.at(-1))
    }
  }
  return { server, store, connect }
}

it('denies every RPC to migrated phones across reconnects and restarts while preserving the computer grant', async () => {
  const { runtime, workspace } = await rig()
  const { dir, computer, phones } = savedDevices()
  const first = startHost(runtime, dir)
  for (const phone of phones) {
    expect(first.store.lookupDeviceKey(phone.deviceId)).toEqual({ kind: 'refused' })
  }
  const { server, store, connect } = startHost(runtime, dir)
  for (const phone of phones) {
    expect(store.lookupDeviceKey(phone.deviceId)).toEqual({ kind: 'refused' })
    expect(store.resolveAuthenticatedPrincipal(phone.deviceId, TEAMMATE)).toBeNull()
    const call = connect(phone.deviceId)
    const reached: string[] = []
    for (const { name } of ALL_RPC_METHODS) {
      if ((await call(name)).error?.code !== 'unauthorized') {
        reached.push(name)
      }
    }
    expect(reached).toEqual([])
    const reconnected = connect(phone.deviceId, { accountId: OTHER.accountId })
    expect(
      await reconnected('rpc.callInParts', { method: 'session.tabs.list', params: {} })
    ).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
    expect(await reconnected('session.tabs.list', { worktree: `id:${workspace}` })).toMatchObject({
      ok: false,
      error: { code: 'unauthorized' }
    })
  }
  await expect(
    server['callAsBotShareDevice'](store.get('phone')!, 'bots.update', {})
  ).rejects.toThrow(/not available/)

  expect(store.resolveAuthenticatedPrincipal(computer.deviceId, OTHER)).toBeNull()
  expect(store.resolveAuthenticatedPrincipal(computer.deviceId, TEAMMATE)).toEqual(computer)
  const desktop = connect(computer.deviceId)
  expect(await desktop('status.get')).toMatchObject({
    ok: true,
    result: { deviceScope: 'runtime' }
  })
  expect(await desktop('bots.list')).toMatchObject({
    ok: true,
    result: { bots: [{ id: TEAMMATE.botId }] }
  })
  expect(await desktop('session.tabs.list', { worktree: `id:${workspace}` })).toMatchObject({
    ok: true
  })
  const shared = { sessionId: O, direction: 'tail' }
  const missing = { sessionId: 'chat-elsewhere', direction: 'tail' }
  expect(await desktop('agentSession.history', shared)).toMatchObject({ ok: true })
  const unidentified = await desktop('agentSession.history', missing)
  expect(unidentified).toMatchObject({
    ok: false,
    error: { code: 'agent_session_identity_required' }
  })
  expect(unidentified).not.toHaveProperty('result')

  const chatsOnly = connect(
    computer.deviceId,
    undefined,
    EVERY_CLAIM.filter((claim) => claim !== BOTS_SHARE_WORKSPACES_CAPABILITY)
  )
  expect(await chatsOnly('agentSession.history', shared)).toMatchObject({ ok: true })
  const refused = await chatsOnly('agentSession.history', missing)
  expect(refused).toMatchObject({ ok: false, error: { code: 'not_found' } })
  expect(refused).not.toHaveProperty('result')
})

it('refuses both phone paths before a write while a desktop can bind and reconnect', async () => {
  const dir = tempDir()
  const store = openStore(dir)
  const ask = { ...TEAMMATE, devicePublicKey: signKey() }
  const { device } = await bindBotShareDevice(store, ask)
  const file = join(dir, 'bot-share-devices.json')
  const saved = readFileSync(file, 'utf8')
  expect(JSON.parse(saved)).toEqual({
    v: 1,
    devices: [{ ...device, ...TEAMMATE, scope: 'runtime' }]
  })
  const phone = { parentDeviceId: device.deviceId, shareId: `share-${TEAMMATE.accountId}` }
  for (const rights of [{ accountPhone: accountPhone() }, { phone }]) {
    for (const devicePublicKey of [ask.devicePublicKey, signKey()]) {
      await expect(
        bindBotShareDevice(store, { ...TEAMMATE, ...rights, devicePublicKey })
      ).rejects.toThrow('Mobile companion access is disabled in Loupist.')
    }
  }
  expect(readFileSync(file, 'utf8')).toBe(saved)
  expect(store.list()).toEqual([device])
  const reopened = openStore(dir)
  expect(await bindBotShareDevice(reopened, ask)).toEqual({ device, added: false })
  expect(reopened.lookupDeviceKey(device.deviceId)).toEqual({ kind: 'found', device })
})

it('never upgrades a signed-in or delegated phone key to desktop rights', async () => {
  const { dir, file, computer, phones } = savedDevices()
  const store = openStore(dir)
  for (const phone of phones) {
    await expect(
      bindBotShareDevice(store, { ...TEAMMATE, devicePublicKey: phone.devicePublicKeyB64 })
    ).rejects.toThrow('device_key_in_use')
  }
  const relayBinding = {
    relayHostId: 'AbCdEf0123_-xyZ9',
    relayDeviceId: computer.deviceId,
    ownerIdentityKey: 'owner',
    inviteExpiresAt: 2
  }
  expect(await store.setRelayBinding(computer.deviceId, relayBinding)).toBe(true)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    v: 1,
    devices: [{ ...computer, relayBinding }, ...phones]
  })
  const restored = openStore(dir)
  expect(restored.list()).toHaveLength(3)
  for (const phone of phones) {
    expect(restored.lookupDeviceKey(phone.deviceId)).toEqual({ kind: 'refused' })
  }
})
