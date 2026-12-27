import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeTreeSync } from '../../../../../shared/file-write/windows-transient-lock-removal'
import * as secureFile from '../../../../../shared/secure-storage/secure-file'
import { classifyE2EEAuth } from '../../mobile/e2ee/mobile-e2ee-auth-validation'
import { devicePrincipalOf, fingerprintAuthenticatedPairingCredential } from './device-principal'
import { DeviceRegistry } from './device-registry'
import { MAX_PAIRING_TOKEN_LENGTH } from './device-token-hash'
import { DEVICE_REGISTRY_FILENAME } from './mobile-pairing-files'

const REPLACEMENT_TOKEN = '1'.repeat(48)

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orca-device-token-hash-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  removeTreeSync(dir)
})

function readRawRegistry(): string {
  return readFileSync(join(dir, DEVICE_REGISTRY_FILENAME), 'utf8')
}

describe('hashed bearer tokens in orca-devices.json', () => {
  it('stores only SHA-256 hashes on disk while authenticating across restarts', () => {
    const registry = new DeviceRegistry(dir)
    const paired = registry.addDevice('Desktop', 'runtime')
    const unscanned = registry.addDevice('Printed QR', 'runtime')
    registry.updateLastSeen(paired.deviceId)

    // Paired devices drop their plaintext token from memory too.
    expect(registry.getSessionToken(paired.deviceId)).toBeUndefined()
    // Pending offers remain reusable in memory during the same session.
    expect(registry.getSessionToken(unscanned.deviceId)).toBe(unscanned.token)

    // Exchanging a ticket stores only exchangeTokenHash, never plaintext.
    registry.exchangePairingTicket(paired.deviceId, paired.token, REPLACEMENT_TOKEN)

    const rawBeforeRestart = readRawRegistry()
    expect(rawBeforeRestart).not.toContain(paired.token)
    expect(rawBeforeRestart).not.toContain(unscanned.token)
    expect(rawBeforeRestart).not.toContain(REPLACEMENT_TOKEN)
    expect(rawBeforeRestart).not.toContain('"token":')
    expect(rawBeforeRestart).not.toContain('"exchangeToken":')

    // After restart, both the unscanned pre-restart QR and the exchanged replacement authenticate.
    const reloaded = new DeviceRegistry(dir)
    expect(reloaded.validateToken(unscanned.token)?.deviceId).toBe(unscanned.deviceId)

    const promoted = reloaded.validateToken(REPLACEMENT_TOKEN)
    expect(promoted?.deviceId).toBe(paired.deviceId)
    expect(devicePrincipalOf(promoted!, REPLACEMENT_TOKEN).callerFingerprint).toBe(
      fingerprintAuthenticatedPairingCredential(paired.token)
    )
    expect(reloaded.validateToken(paired.token)).toBeNull()
    expect(readRawRegistry()).not.toContain(REPLACEMENT_TOKEN)
  })

  it('migrates legacy plaintext rows on startup without breaking existing pairings', () => {
    const legacyToken = 'legacy-paired-device-token-0123456789abcdef'
    const legacyExchange = 'a'.repeat(48)
    const path = join(dir, DEVICE_REGISTRY_FILENAME)
    writeFileSync(
      path,
      JSON.stringify([
        {
          deviceId: 'legacy-phone',
          name: 'Old iPhone',
          token: 'disabled-phone-token',
          scope: 'mobile',
          pairedAt: 1000,
          lastSeenAt: 2000
        },
        {
          deviceId: 'legacy-desktop',
          name: 'Old Laptop',
          token: legacyToken,
          scope: 'runtime',
          pairedAt: 1000,
          lastSeenAt: 2000
        },
        {
          deviceId: 'legacy-exchanging',
          name: 'Old Desktop',
          token: 'b'.repeat(48),
          exchangeToken: legacyExchange,
          ticket: true,
          ticketFirstSeenAt: 2000,
          scope: 'runtime',
          pairedAt: 1000,
          lastSeenAt: 2000
        }
      ])
    )

    const registry = new DeviceRegistry(dir)

    // Disk file is migrated in place so no plaintext bearer tokens remain at rest.
    const raw = readRawRegistry()
    expect(raw).not.toContain(legacyToken)
    expect(raw).not.toContain(legacyExchange)
    expect(raw).not.toContain('"token":')
    expect(raw).not.toContain('"exchangeToken":')

    expect(raw).not.toContain('disabled-phone-token')
    expect(registry.getDevice('legacy-phone')?.scope).toBe('mobile')
    expect(registry.validateToken('disabled-phone-token')).toBeNull()
    expect(registry.listDevices().map((device) => device.deviceId)).toEqual([
      'legacy-desktop',
      'legacy-exchanging'
    ])
    const laptop = registry.validateToken(legacyToken)
    expect(laptop?.deviceId).toBe('legacy-desktop')
    expect(devicePrincipalOf(laptop!, legacyToken).callerFingerprint).toBe(
      fingerprintAuthenticatedPairingCredential(legacyToken)
    )

    // Pending legacy exchange still promotes cleanly.
    const desktop = registry.validateToken(legacyExchange)
    expect(desktop?.deviceId).toBe('legacy-exchanging')
    expect(registry.validateToken('b'.repeat(48))).toBeNull()
  })

  it('keeps orca-devices.json intact when startup hash migration fails on a partially corrupt registry', () => {
    const legacyToken = 'legacy-paired-desktop-token-0123456789abcdef'
    writeFileSync(
      join(dir, DEVICE_REGISTRY_FILENAME),
      JSON.stringify([
        {
          deviceId: 'legacy-desktop',
          name: 'Laptop',
          token: legacyToken,
          scope: 'runtime',
          pairedAt: 1000,
          lastSeenAt: 2000
        },
        { deviceId: 'corrupt-row', bogus: true }
      ])
    )
    vi.spyOn(secureFile, 'writeDurableSecureJsonFile').mockImplementationOnce(() => {
      throw new Error('disk full')
    })

    const firstBoot = new DeviceRegistry(dir)
    expect(firstBoot.validateToken(legacyToken)?.deviceId).toBe('legacy-desktop')
    expect(
      readdirSync(dir).some((name) => name.startsWith(`${DEVICE_REGISTRY_FILENAME}.corrupt-`))
    ).toBe(true)

    // Restarting after the interrupted startup write must still load and authenticate the desktop, then migrate cleanly.
    const nextBoot = new DeviceRegistry(dir)
    expect(nextBoot.validateToken(legacyToken)?.deviceId).toBe('legacy-desktop')
    const raw = readRawRegistry()
    expect(raw).not.toContain(legacyToken)
    expect(raw).not.toContain('"token":')
  })

  it('rejects oversized bearer token candidates at the E2EE auth and registry boundaries', () => {
    const oversized = 'x'.repeat(MAX_PAIRING_TOKEN_LENGTH + 1)
    expect(
      classifyE2EEAuth(JSON.stringify({ type: 'e2ee_auth', deviceToken: oversized }), null)
    ).toEqual({ kind: 'invalid' })
    expect(
      classifyE2EEAuth(
        JSON.stringify({
          type: 'e2ee_auth',
          v: 2,
          transcriptHashB64: 'hash',
          deviceToken: oversized
        }),
        { transcriptHashB64: 'hash' }
      )
    ).toEqual({ kind: 'invalid' })

    const registry = new DeviceRegistry(dir)
    const device = registry.addDevice('Desktop', 'runtime')
    expect(registry.validateToken(oversized)).toBeNull()
    expect(registry.validateToken(device.token)?.deviceId).toBe(device.deviceId)
  })
})
