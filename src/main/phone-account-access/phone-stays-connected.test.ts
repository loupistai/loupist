import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nacl from 'tweetnacl'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { BotShareDeviceStore } from '../runtime/rpc/server/pairing/bot-share-device-store'
import { DeviceRegistry } from '../runtime/rpc/server/pairing/device-registry'
import { hasPersistedPairedRemoteClients } from '../runtime/rpc/server/pairing/device-registry-file-read'
import { hashPairingToken } from '../runtime/rpc/server/pairing/device-token-hash'
import {
  BOT_SHARE_DEVICES_FILENAME,
  DEVICE_REGISTRY_FILENAME
} from '../runtime/rpc/server/pairing/mobile-pairing-files'
import { AccountPhonesStore } from './account-phones-store'
import { phoneOpenRefusal } from './phone-open-refusal'
import { PhonePassVerifier } from './phone-pass-verifier'
import { b64, pass, phone } from './phone-pass.test-fixture'
import { TeammatePhones } from './teammate-phones'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'loupist-saved-phones-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const owner = { accountId: 'ada', sessionId: 'rtf_phone', phoneKey: b64(phone.publicKey) }
const damaged = { accountId: '', sessionId: '', phoneKey: '' }

it('excludes migrated phones from startup and live remote access while a desktop still authenticates', async () => {
  const path = join(root, DEVICE_REGISTRY_FILENAME)
  const seen = { pairedAt: 1, lastSeenAt: 2, pairingReach: 'network' }
  const signedIn = {
    ...seen,
    deviceId: 'signed-in',
    scope: 'mobile',
    accountPhone: owner,
    tokenHash: hashPairingToken('signed-in-token')
  }
  const fork = {
    ...seen,
    deviceId: 'keyed',
    scope: 'mobile',
    accountPhone: owner,
    credentialKind: 'device-key',
    devicePublicKeyB64: b64(nacl.sign.keyPair().publicKey),
    forkedFrom: signedIn.deviceId
  }
  const phones = [
    signedIn,
    fork,
    { ...seen, deviceId: 'legacy-qr', tokenHash: hashPairingToken('qr-token') },
    {
      ...signedIn,
      deviceId: 'damaged',
      accountPhone: 7,
      tokenHash: hashPairingToken('damaged-token')
    }
  ]
  await writeFile(path, JSON.stringify(phones))
  expect(await hasPersistedPairedRemoteClients(root)).toBe(false)
  const mobileOnly = new DeviceRegistry(root)
  expect(mobileOnly.isReadable()).toBe(true)
  expect(mobileOnly.listDevices()).toEqual([])
  expect(mobileOnly.getDevice('keyed')?.accountPhone).toEqual(owner)
  expect(mobileOnly.getDevice('damaged')?.accountPhone).toEqual(damaged)
  expect(mobileOnly.getDevice('legacy-qr')?.accountPhone).toBeUndefined()

  const desktop = {
    ...seen,
    deviceId: 'desktop',
    scope: 'runtime',
    tokenHash: hashPairingToken('desktop-token')
  }
  const saved = JSON.stringify([...phones, desktop])
  await writeFile(path, saved)
  expect(await hasPersistedPairedRemoteClients(root)).toBe(true)
  const reopened = new DeviceRegistry(root)
  expect(reopened.listDevices().map((d) => d.deviceId)).toEqual(['desktop'])
  expect(reopened.validateToken('desktop-token')?.deviceId).toBe('desktop')
  for (const token of ['signed-in-token', 'qr-token', 'damaged-token']) {
    expect(reopened.validateToken(token)).toBeNull()
  }
  expect(reopened.lookupDeviceKey('keyed')).toEqual({ kind: 'refused' })
  expect(
    reopened.resolveAuthenticatedPrincipal({ deviceId: 'keyed', credentialRevision: 0 })
  ).toBeNull()
  expect(await readFile(path, 'utf8')).toBe(saved)
})

it('keeps a damaged shared-phone identity denied even with an active share for the owner', async () => {
  const grant = { botId: 'agent-1', accountId: owner.accountId }
  const row = {
    ...grant,
    deviceId: 'teammate',
    scope: 'signed-in-phone',
    devicePublicKeyB64: b64(nacl.sign.keyPair().publicKey),
    accountPhone: 7,
    pairedAt: 1
  }
  const file = join(root, BOT_SHARE_DEVICES_FILENAME)
  const saved = JSON.stringify({ v: 1, devices: [row] })
  await writeFile(file, saved)
  const store = new BotShareDeviceStore(
    root,
    (device) => device.botId === grant.botId && device.accountId === grant.accountId
  )
  expect(store.get(row.deviceId)?.accountPhone).toEqual(damaged)
  expect(store.lookupDeviceKey(row.deviceId)).toEqual({ kind: 'refused' })
  expect(store.resolveAuthenticatedPrincipal(row.deviceId, grant)).toBeNull()
  expect(await readFile(file, 'utf8')).toBe(saved)
})

it('retains offline removals across restarts without mixing owners or clearing teammate refusals on malformed updates', async () => {
  const store = new AccountPhonesStore(root)
  await store.remove(owner)
  await store.remove({ accountId: 'bob', sessionId: 'rtf_bob' })
  const reopened = new AccountPhonesStore(root)
  await reopened.load()
  expect(reopened.toSignOut('ada')).toEqual(['rtf_phone'])
  expect(reopened.toSignOut('bob')).toEqual(['rtf_bob'])
  expect(
    phoneOpenRefusal({
      phone: owner,
      account: owner.accountId,
      removedSessionIds: reopened.removedSessionIds(),
      kind: 'desktop',
      relayBlocked: false
    })
  ).toBe('phone_removed')

  const active = new Set(['rtf_before', 'rtf_after', owner.sessionId])
  const origin = 'about:blank'
  const teammates = new TeammatePhones({
    passes: new PhonePassVerifier({ origin, fetchImpl: globalThis.fetch }),
    endPhones: (ended) => ended.forEach((sessionId) => active.delete(sessionId))
  })
  teammates.heard(['rtf_before'])
  teammates.heard([7, '', 'rtf_after'])
  teammates.heard({ ids: [owner.sessionId] })
  expect(teammates.hasEnded('rtf_before')).toBe(true)
  expect(teammates.hasEnded('rtf_after')).toBe(true)
  expect(teammates.hasEnded(owner.sessionId)).toBe(false)
  expect([...active]).toEqual([owner.sessionId])
  expect(await teammates.check(owner, pass({ iss: origin }))).toBe('bad_pass')

  await reopened.signedOut(owner.sessionId)
  const restored = new AccountPhonesStore(root)
  await restored.load()
  expect(restored.toSignOut('ada')).toEqual([])
  expect(restored.toSignOut('bob')).toEqual(['rtf_bob'])
  expect(restored.removedSessionIds()).toContain(owner.sessionId)
})
