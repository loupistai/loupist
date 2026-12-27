import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { installFakeAppEnvironment } from '../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import type { Store } from '../../persistence/loading-store/store'
import { resolveConsent } from '../../telemetry/consent'
import { createOrcadProfileStateStartup } from './orcad-profile-state-startup'

let root: string
let workerPath: string
const userDataPaths: string[] = []

vi.mock('../../persistence/profile-state/writer/profile-state-writer-worker-path', () => ({
  resolveProfileStateWriterWorkerPath: () => workerPath
}))

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'orcad-usage-sharing-writer-'))
  workerPath = join(root, 'profile-state-writer-worker-entry.cjs')
  await build({
    entryPoints: ['src/main/persistence/profile-state/writer/profile-state-writer-worker-entry.ts'],
    outfile: workerPath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const path of userDataPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

function newUserData(): string {
  const path = mkdtempSync(join(tmpdir(), 'orcad-usage-sharing-'))
  userDataPaths.push(path)
  installFakeAppEnvironment({ getPath: () => path })
  return path
}

async function openThenClose<T>(
  userDataPath: string,
  read: (store: Store) => T,
  desktopProfile = false
): Promise<T> {
  const { store } = await createOrcadProfileStateStartup(userDataPath, { desktopProfile })
  const value = read(store)
  await store.flushAsync()
  await store.freezeWritesAsync()
  return value
}

/** The desktop's backend core opens profiles through the same startup. */
const openAsDesktop = <T>(userDataPath: string, read: (store: Store) => T): Promise<T> =>
  openThenClose(userDataPath, read, true)

it('keeps sharing off when a desktop first opens a server profile', async () => {
  const userDataPath = newUserData()
  for (const name of ['CI', 'GITHUB_ACTIONS', 'DO_NOT_TRACK', 'ORCA_TELEMETRY_DISABLED']) {
    vi.stubEnv(name, undefined)
  }
  const first = await openThenClose(userDataPath, (store) => store.getSettings())
  expect(first.telemetry).not.toHaveProperty('optedIn')
  expect(resolveConsent(first)).toEqual({ effective: 'disabled', reason: 'orca_disabled' })

  const restarted = await openThenClose(userDataPath, (store) => store.getSettings().telemetry)
  expect(restarted).toEqual(first.telemetry)

  const desktop = await openAsDesktop(userDataPath, (store) => store.getSettings())
  expect(desktop.telemetry).toEqual({ ...first.telemetry, optedIn: false })
  expect(resolveConsent(desktop).effective).toBe('disabled')
  const reopened = await openThenClose(userDataPath, (store) => store.getSettings().telemetry)
  expect(reopened).toEqual(desktop.telemetry)
})

it('defaults a new desktop to off and preserves a legacy opt-in without activating it', async () => {
  const userDataPath = newUserData()
  const fresh = await openAsDesktop(userDataPath, (store) => {
    const telemetry = store.getSettings().telemetry
    if (!telemetry) {
      throw new Error('Desktop profile has no telemetry settings')
    }
    store.updateSettings({ telemetry: { ...telemetry, optedIn: true } })
    return telemetry
  })
  expect(fresh.optedIn).toBe(false)

  for (const desktopProfile of [false, true]) {
    const reopened = await openThenClose(
      userDataPath,
      (store) => store.getSettings(),
      desktopProfile
    )
    expect(reopened.telemetry).toEqual({ ...fresh, optedIn: true })
    expect(resolveConsent(reopened)).toEqual({ effective: 'disabled', reason: 'orca_disabled' })
  }
})
