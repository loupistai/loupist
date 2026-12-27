import type * as ChildProcess from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  claudeKeychainService,
  readActiveClaudeKeychainCredentialsStrict,
  snapshotClaudeKeychainCredentials,
  writeActiveClaudeKeychainCredentials
} from './keychain'

import { ProviderKeychainDisabledError } from '../../macos-keychain/generic-password'
import {
  forgetKeychainApproval,
  needsKeychainApproval,
  startKeychainApprovalRead
} from './keychain-approval-reads'

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execFile: () => {
    throw new Error('Unexpected security command')
  }
}))
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof FsPromises>()),
  realpath: async (path: string) => path
}))
vi.mock('../../macos-keychain/write-large-password', () => ({
  writeLargeKeychainPassword: async () => {
    throw new Error('Unexpected write to the native credential store')
  }
}))

const config = '/loupist-synthetic-login'
const service = claudeKeychainService(config)

beforeEach(() => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  forgetKeychainApproval(service)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('blocks small and large credential changes before scheduling rollback or approval', async () => {
  for (const size of [8, 6900]) {
    const login = JSON.stringify({ mcpOAuth: { s: { accessToken: 'x'.repeat(size) } } })
    await expect(
      writeActiveClaudeKeychainCredentials(config, login, () => {
        throw new Error('Credential change recorded before authorization')
      })
    ).rejects.toBeInstanceOf(ProviderKeychainDisabledError)
    expect(needsKeychainApproval(service)).toBe(false)
  }
})

it('re-auth detaches a timed-out approval and reports the current access denial', async () => {
  const pending = Promise.withResolvers<void>()
  const old = startKeychainApprovalRead(service, 'synthetic', pending.promise)
  const poll = expect(readActiveClaudeKeychainCredentialsStrict(config)).rejects.toMatchObject({
    code: 'ETIMEDOUT'
  })
  await vi.advanceTimersByTimeAsync(3_250)
  await poll

  const snapshot = snapshotClaudeKeychainCredentials(config).catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(0)
  const superseded = new Error('Superseded login')
  pending.reject(superseded)
  await expect(old).rejects.toBe(superseded)
  expect(await snapshot).toBeInstanceOf(ProviderKeychainDisabledError)
})
