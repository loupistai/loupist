import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  getAppEnvironment,
  setAppEnvironment,
  type AppEnvironment
} from '../../shared/app-lifecycle/app-environment'
import { desktopProfileCandidate } from '../../shared/app-lifecycle/identity/loupist-profile'
import { initDataPath } from '../persistence/loading-store/user-data-path'
import { _resetSecretStoreForTests, setSecretStore } from '../../shared/secure-storage/secret-store'
import {
  DEEPSEEK_API_KEY_ENVELOPE_PREFIX,
  deepSeekApiKeyEnvelopeFile,
  readSavedDeepSeekApiKey
} from './deepseek-api-key-store'
import {
  assertDeepSeekApiKeyOpensHere,
  getDeepSeekCredentialsStatus,
  saveDeepSeekApiKeyCredential
} from './deepseek-credential-commands'

describe('deepseek-credential-commands', () => {
  let root: string
  let environment: AppEnvironment
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'loupist-deepseek-cred-'))
    environment = getAppEnvironment()
    setAppEnvironment({
      ...environment,
      getPath: (name) =>
        name === 'userData' ? desktopProfileCandidate(root) : environment.getPath(name)
    })
    initDataPath()
    setSecretStore({
      isEncryptionAvailable: () => true,
      encryptString: (plaintext) => Buffer.from(`sealed:${plaintext}`, 'utf8'),
      decryptString: (ciphertext) => {
        const text = ciphertext.toString('utf8')
        if (!text.startsWith('sealed:')) {
          throw new Error('foreign ciphertext')
        }
        return text.slice('sealed:'.length)
      },
      describeProtectionGap: () => null
    })
  })

  afterEach(() => {
    _resetSecretStoreForTests()
    setAppEnvironment(environment)
    initDataPath()
    rmSync(root, { recursive: true, force: true })
  })

  it('protects another app’s seal from paired writes and accepts a local replacement', async () => {
    const keyPath = deepSeekApiKeyEnvelopeFile().path
    expect(keyPath).toBe(join(root, 'loupist-desktop', 'credentials', 'deepseek-api-key.enc'))
    mkdirSync(dirname(keyPath), { recursive: true })
    const payload = Buffer.from('other-app-seal').toString('base64')
    const original = Buffer.from(`${DEEPSEEK_API_KEY_ENVELOPE_PREFIX}encrypted:${payload}`)
    writeFileSync(keyPath, original, { mode: 0o600 })

    expect(await getDeepSeekCredentialsStatus()).toMatchObject({
      apiKeyConfigured: true,
      apiKeyUnreadable: 'sealed-elsewhere'
    })
    await expect(assertDeepSeekApiKeyOpensHere()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        ![keyPath, payload, 'other-app-seal'].some((secret) => error.message.includes(secret))
    )
    const preserved = readFileSync(keyPath)
    expect(preserved.length).toBe(original.length)
    expect(preserved.equals(original)).toBe(true)

    const updated = await saveDeepSeekApiKeyCredential(null, 'sk-local-replacement')
    expect(updated).toMatchObject({
      apiKeyConfigured: true,
      apiKeyUnreadable: undefined,
      apiKeyProtection: 'sealed'
    })
    await expect(assertDeepSeekApiKeyOpensHere()).resolves.toBeUndefined()
    expect(await readSavedDeepSeekApiKey()).toBe('sk-local-replacement')
  })
})
