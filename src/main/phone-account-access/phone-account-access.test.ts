import { createHmac } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openComputerCode, sealComputerCode } from '../../shared/bots/bot-team-share-seal'
import { ORCA_CLOUD_PHONE_SIGN_IN_FLAG } from '../../shared/orca-profiles/orca-cloud-capabilities'
import { createDefaultLocalOrcaProfile } from '../../shared/orca-profiles/orca-profiles'
import { NODE_PAIRED_E2EE_PRIMITIVES } from '../../shared/remote-runtime/e2ee/node/paired-e2ee-node-primitives'
import {
  getActiveOrcaSessionAccount,
  initializeActiveTeamProfile,
  isActiveCloudFlagOn
} from '../orca-profiles/cloud-auth/active-team-capabilities'
import { getOrcaCloudAuthConfig } from '../orca-profiles/cloud-auth/profile-cloud-auth-config'
import { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrcaRuntimeRpcServer } from '../runtime/rpc/server/runtime-rpc'
import { createPhoneAccountAccess } from './phone-account-access-install'
import { phoneOpenRefusal } from './phone-open-refusal'
import { checkSignedPhonePass, PhonePassVerifier } from './phone-pass-verifier'
import { AUTH, b64, firstKey, pass, phone, secondKey, thief } from './phone-pass.test-fixture'
import { phoneSignInOn } from './phone-sign-in-switch'

const keys = new Map([[firstKey.kid, firstKey.publicKey]])
const claims = { accountId: 'ada', sessionId: 'rtf_phone', phoneKey: b64(phone.publicKey) }

it('keeps a fresh profile and a restored sign-in with phone access enabled from opening a listener or issuing offers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loupist-phone-access-'))
  const runtime = new OrcaRuntimeService()
  const server = new OrcaRuntimeRpcServer({ runtime, userDataPath: root })
  const local = createDefaultLocalOrcaProfile(1)
  const identity = {
    userId: 'ada',
    cloudProfileId: 'cp-ada',
    email: 'ada@example.test',
    linkedAt: 1
  }
  const config = getOrcaCloudAuthConfig(
    { ORCA_CLOUD_API_URL: AUTH, ORCA_CLOUD_CLIENT_ID: 'test' },
    false,
    false
  )
  const access = () =>
    createPhoneAccountAccess(runtime, 'desktop', config, root, getActiveOrcaSessionAccount)
  try {
    initializeActiveTeamProfile(root, local)
    expect(phoneSignInOn()).toBe(false)
    expect(access()).toBeNull()
    await expect(
      server.createMobilePairingOffer({ connectionMode: 'local-only', exposure: 'as-bound' })
    ).rejects.toThrow()

    const now = Date.UTC(2100, 0, 1)
    initializeActiveTeamProfile(root, { ...local, cloud: identity })({
      accessToken: 'test-access',
      refreshToken: 'test-refresh',
      expiresAt: now + 60_000,
      identity,
      capabilities: { flags: { [ORCA_CLOUD_PHONE_SIGN_IN_FLAG]: true }, refreshedAt: now }
    })
    expect(isActiveCloudFlagOn(ORCA_CLOUD_PHONE_SIGN_IN_FLAG)).toBe(true)
    expect(phoneSignInOn()).toBe(false)
    expect(access()).toBeNull()
    await expect(
      server.createMobilePairingOffer({ connectionMode: 'automatic', exposure: 'widen' })
    ).rejects.toThrow()
    await expect(
      server.createAccountPhoneOffer('Phone', { ...claims, until: now + 60_000 })
    ).rejects.toThrow()
    expect(server.getBoundWebSocketHost()).toBeNull()
    expect(server.getMobileSocketWiring()).toBeNull()
    expect(await readdir(root)).toEqual([])
  } finally {
    initializeActiveTeamProfile(root, local)
    await server.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses even a well-signed pass before fetching keys', async () => {
  const origin = 'about:blank'
  const signed = pass({ iss: origin })
  expect(checkSignedPhonePass(signed, keys, origin, 0)).toMatchObject(claims)
  const verifier = new PhonePassVerifier({ origin, fetchImpl: globalThis.fetch })
  await expect(verifier.verify(signed)).resolves.toBe('bad_pass')
})

it('validates signed claims, issuer, audience, purpose and key rotation offline', () => {
  const check = (token: string) => checkSignedPhonePass(token, keys, AUTH, 0)
  const signed = pass()
  const [head, body, signature] = signed.split('.')
  const publicKey = firstKey.publicKey.export({ type: 'spki', format: 'pem' })
  const hmacInput = pass({}, firstKey, { alg: 'HS256', kid: firstKey.kid })
    .split('.')
    .slice(0, 2)
    .join('.')
  const otherBody = pass({ sub: 'bob' }).split('.')[1]
  for (const invalid of [
    'a.b.c',
    `${head}.${body}.`,
    `${head}.${otherBody}.${signature}`,
    `${hmacInput}.${createHmac('sha256', publicKey).update(hmacInput).digest('base64url')}`,
    pass({}, { ...secondKey, kid: firstKey.kid }),
    pass({}, secondKey),
    pass({ iss: 'https://other.example.test' }),
    pass({ aud: 'orca-connector-wake' }),
    pass({ purpose: 'connector-wake' })
  ]) {
    expect(check(invalid)).toBe('bad_pass')
  }
  const rotated = new Map([[secondKey.kid, secondKey.publicKey]])
  expect(checkSignedPhonePass(signed, rotated, AUTH, 0)).toBe('bad_pass')
  expect(checkSignedPhonePass(pass({}, secondKey), rotated, AUTH, 0)).toMatchObject(claims)
})

it('bounds the lifetime of an offline pass on the issuer clock', () => {
  const now = 1_800_000_000
  const hour = 3600
  const ahead = 6 * hour
  const check = (iat: number, exp: number) =>
    checkSignedPhonePass(pass({ iat, exp }), keys, AUTH, ahead * 1000, now * 1000)
  const issued = now + ahead
  expect(check(issued, issued + hour)).toEqual({ ...claims, until: (now + hour + 300) * 1000 })
  expect(check(issued + 600, issued + hour)).toBe('bad_pass')
  expect(check(issued, issued + 4 * hour)).toBe('bad_pass')
  expect(check(issued - hour, issued - 301)).toBe('pass_expired')
})

it('binds eligibility to the signed account, revocations and desktop relay policy', () => {
  const facts = {
    phone: claims,
    account: 'ada',
    removedSessionIds: [],
    kind: 'desktop',
    relayBlocked: false
  } as const
  expect(phoneOpenRefusal(facts)).toBeNull()
  expect(phoneOpenRefusal({ ...facts, account: 'bob' })).toBe('not_this_account')
  expect(phoneOpenRefusal({ ...facts, removedSessionIds: ['rtf_phone'] })).toBe('phone_removed')
  expect(phoneOpenRefusal({ ...facts, kind: 'serve' })).toBe('failed')
  expect(phoneOpenRefusal({ ...facts, relayBlocked: true })).toBe('company_rule')
})

it('opens a sealed payload only for its intended phone and request', () => {
  const sealed = sealComputerCode(NODE_PAIRED_E2EE_PRIMITIVES, {
    sealKey: claims.phoneKey,
    code: { v: 1, requestId: 'open-1', pairingUrl: 'offline-fixture' }
  })
  const open = (sealSecretKey: Uint8Array, requestId: string) =>
    openComputerCode(NODE_PAIRED_E2EE_PRIMITIVES, { sealSecretKey, sealed, requestId })
  expect(open(phone.secretKey, 'open-1')).toBe('offline-fixture')
  expect(open(phone.secretKey, 'open-2')).toBeNull()
  expect(open(thief.secretKey, 'open-1')).toBeNull()
})
