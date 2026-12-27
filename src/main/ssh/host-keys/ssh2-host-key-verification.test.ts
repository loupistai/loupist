import { mkdir, mkdtemp, rename, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { parseSshGOutput } from '../config/ssh-g-config-resolution'
import {
  getSshHostKeyStoreFile,
  initSshHostKeyStoreFile,
  isTrusted,
  trustHostKey
} from './ssh-host-key-store'
import {
  createSsh2HostKeyVerification,
  readHostKeyTrustSources
} from './ssh2-host-key-verification'

const HOST = 'build-01'

function ed25519Key(seed: string) {
  const keyType = 'ssh-ed25519'
  const length = Buffer.alloc(4)
  length.writeUInt32BE(keyType.length, 0)
  const key = Buffer.concat([length, Buffer.from(keyType), Buffer.from(seed.padEnd(32, '.'))])
  return { host: HOST, port: 22, keyType, key }
}

const PINNED = ed25519Key('pinned')
const CHANGED = ed25519Key('changed')

let directory: string
let storeFile: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'loupist-host-key-verification-'))
  const dataFile = join(directory, 'orca-data.json')
  storeFile = getSshHostKeyStoreFile(dataFile)
  initSshHostKeyStoreFile(dataFile)
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

/** A directory at the store path fails reads on every OS, unlike chmod. */
async function whileStoreIsUnreadable<T>(read: () => Promise<T>): Promise<T> {
  const aside = `${storeFile}.aside`
  await rename(storeFile, aside)
  await mkdir(storeFile)
  try {
    return await read()
  } finally {
    await rmdir(storeFile)
    await rename(aside, storeFile)
  }
}

async function offerKey(
  offered: Buffer,
  options: { strictHostKeyChecking?: string; storeUnreadable?: boolean } = {}
) {
  const resolved = parseSshGOutput(
    [
      `hostname ${HOST}`,
      `userknownhostsfile "${join(directory, 'known_hosts')}"`,
      `stricthostkeychecking ${options.strictHostKeyChecking ?? 'ask'}`
    ].join('\n')
  )
  const read = () => readHostKeyTrustSources(resolved, false)
  const sources = await (options.storeUnreadable ? whileStoreIsUnreadable(read) : read())
  const fingerprints: string[] = []
  const { verifier, verdict } = createSsh2HostKeyVerification(
    { host: HOST, port: 22 },
    {
      target: { id: 't', label: HOST, host: HOST, port: 22, username: 'dev' },
      hostKeyResolved: resolved,
      isCurrentAttempt: () => true,
      onAcceptedFingerprint: (fingerprint) => fingerprints.push(fingerprint)
    },
    sources
  )
  const decisions: boolean[] = []
  expect(verifier(offered, (ok) => decisions.push(ok))).toBeUndefined()
  expect(decisions).toHaveLength(1)
  const [accepted] = decisions
  expect(fingerprints).toHaveLength(accepted ? 1 : 0)
  // Recording is fire-and-forget; another write drains the same queue.
  await trustHostKey({ ...PINNED, host: 'queue-drain' })
  return { accepted, outcome: verdict.rejection?.outcome ?? null }
}

describe('Loupist host key store evidence', () => {
  it('never replaces a pinned key after the store could not be read', async () => {
    await trustHostKey(PINNED)

    expect(await offerKey(CHANGED.key, { storeUnreadable: true })).toEqual({
      accepted: true,
      outcome: null
    })

    expect(await isTrusted(PINNED)).toBe('match')
    expect(await offerKey(CHANGED.key)).toEqual({ accepted: false, outcome: 'mismatch' })
  })

  it('still rejects under StrictHostKeyChecking=yes when the store could not be read', async () => {
    await trustHostKey(PINNED)

    expect(
      await offerKey(CHANGED.key, { storeUnreadable: true, strictHostKeyChecking: 'true' })
    ).toEqual({ accepted: false, outcome: 'unknown' })
    expect(await isTrusted(PINNED)).toBe('match')
  })
})
