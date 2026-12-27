import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeAppEnvironment } from '../../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { createSettings } from '../runtime-home-settings-test-fixtures'
import {
  createManagedAuth,
  getRuntimeCodexHomePath,
  setupRuntimeHomeTest,
  teardownRuntimeHomeTest,
  testState
} from '../runtime-home-service-test-harness'

beforeEach(() => installFakeAppEnvironment({ getPath: () => testState.userDataDir }))

const historyImports = vi.hoisted((): Promise<void>[] => [])
vi.mock(import('./legacy-history-migration'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    settleLegacyHistoryImport: (...args: Parameters<typeof actual.settleLegacyHistoryImport>) => {
      const settled = actual.settleLegacyHistoryImport(...args)
      historyImports.push(settled)
      return settled
    }
  }
})

function writeHistory(accountId: string, contents: string): string {
  const managedHomePath = createManagedAuth(
    testState.userDataDir,
    accountId,
    '{"account":"managed"}\n'
  )
  writeFileSync(join(managedHomePath, 'history.jsonl'), contents, 'utf-8')
  return managedHomePath
}

function blockSessionCopies(managedHomePath: string): void {
  // A file where a session folder must go: the session copy throws.
  mkdirSync(join(managedHomePath, 'sessions', 'nested'), { recursive: true })
  writeFileSync(join(managedHomePath, 'sessions', 'nested', 'rollout.jsonl'), '{}', 'utf-8')
  mkdirSync(join(getRuntimeCodexHomePath(), 'sessions'), { recursive: true })
  writeFileSync(join(getRuntimeCodexHomePath(), 'sessions', 'nested'), 'not a folder', 'utf-8')
}

function migrationMarkerPath(): string {
  return join(testState.userDataDir, 'codex-runtime-home', 'migration-v1.json')
}

async function migrateManagedState(): Promise<void> {
  const { initDataPath } = await import('../../../persistence/loading-store/user-data-path')
  const { SharedCodexHomeLayout } = await import('../shared-codex-home-layout')
  const { LegacyCodexHomeMigration } = await import('./legacy-codex-home-migration')
  initDataPath()
  const layout = new SharedCodexHomeLayout()
  expect(layout.getRuntimeHomePath()).toBe(getRuntimeCodexHomePath())
  expect(layout.getManagedAccountsRoot()).toBe(join(testState.userDataDir, 'codex-accounts'))
  const settings = createSettings()
  new LegacyCodexHomeMigration({ getSettings: () => settings }, layout).migrateManagedState()
}

// A later launch starts after the previous process ended. Overlapping them on Windows lets the
// earlier launch's history read hold the state file open while the next launch's blocking rename
// retries park the event loop that would close it, so the rename fails with EPERM.
async function retryMigration(): Promise<void> {
  await Promise.all(historyImports.splice(0))
  vi.resetModules()
  await migrateManagedState()
}

async function migrateAndWait(): Promise<void> {
  await migrateManagedState()
  await waitForHistorySettled()
}

// Settled: the history import landed or was skipped, so nothing more is owed.
async function waitForHistorySettled(): Promise<void> {
  await vi.waitFor(
    () =>
      expect(readFileSync(historyStatePath(), 'utf-8')).toContain('"historyImportSettled":true'),
    { timeout: WAIT_MS }
  )
}

function historyStatePath(): string {
  return join(testState.userDataDir, 'codex-runtime-home', 'migration-v1-history.json')
}

// History import runs after the synchronous session migration.
const WAIT_MS = 20_000

async function removeAccountHome(managedHomePath: string): Promise<void> {
  const { CodexManagedHomeLifecycle } =
    await import('../../managed-homes/codex-managed-home-lifecycle')
  const { CodexManagedHomePath } = await import('../../managed-homes/codex-managed-home-path')
  await new CodexManagedHomeLifecycle(new CodexManagedHomePath()).safeRemove(
    managedHomePath,
    'account-1'
  )
}

vi.mock(import('node:os'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    homedir: () => testState.fakeHomeDir
  }
})

describe('LegacyCodexHomeMigration', () => {
  beforeEach(() => {
    setupRuntimeHomeTest()
  })

  afterEach(async () => {
    await Promise.all(historyImports.splice(0))
    teardownRuntimeHomeTest()
  })

  // File symlinks need Developer Mode or elevation on Windows.
  it.skipIf(process.platform === 'win32')(
    'imports a linked account history and ignores an account folder without a home folder',
    async () => {
      const elsewhere = join(testState.userDataDir, 'elsewhere-history.jsonl')
      writeFileSync(elsewhere, '{"id":"linked-1"}\n', 'utf-8')
      const managedHomePath = createManagedAuth(
        testState.userDataDir,
        'account-1',
        '{"account":"managed"}\n'
      )
      symlinkSync(elsewhere, join(managedHomePath, 'history.jsonl'))
      const orphan = join(testState.userDataDir, 'codex-accounts', 'orphan')
      mkdirSync(orphan, { recursive: true })
      writeFileSync(join(orphan, 'home'), 'not a folder', 'utf-8')

      await migrateAndWait()

      expect(readFileSync(join(getRuntimeCodexHomePath(), 'history.jsonl'), 'utf-8')).toBe(
        '{"id":"linked-1"}\n'
      )
      expect(readFileSync(elsewhere, 'utf-8')).toBe('{"id":"linked-1"}\n')
    }
  )

  it('never writes an existing shared history, and account removal keeps the account history', async () => {
    const runtimeHistoryPath = join(getRuntimeCodexHomePath(), 'history.jsonl')
    writeFileSync(runtimeHistoryPath, '{"id":"shared-1"}', 'utf-8')
    const initial = statSync(runtimeHistoryPath)
    const managedHomePath = writeHistory('account-1', '{"id":"legacy-1"}\n')

    await migrateManagedState()
    // Startup itself must not rewrite it, before the import settles.
    expect(readFileSync(runtimeHistoryPath, 'utf-8')).toBe('{"id":"shared-1"}')
    await waitForHistorySettled()
    await removeAccountHome(managedHomePath)

    expect(readFileSync(runtimeHistoryPath, 'utf-8')).toBe('{"id":"shared-1"}')
    expect(statSync(runtimeHistoryPath)).toMatchObject({
      ino: initial.ino,
      mtimeMs: initial.mtimeMs
    })
    expect(existsSync(join(managedHomePath, 'auth.json'))).toBe(false)
    expect(readFileSync(join(managedHomePath, 'history.jsonl'), 'utf-8')).toBe(
      '{"id":"legacy-1"}\n'
    )
  })

  it('keeps no conflict copy while a session pass fails, then the latest bytes once it succeeds', async () => {
    const runtimeSessionsDir = join(getRuntimeCodexHomePath(), 'sessions')
    mkdirSync(runtimeSessionsDir, { recursive: true })
    writeFileSync(join(runtimeSessionsDir, 'session.json'), '{"runtime":1}', 'utf-8')
    const managedHomePath = writeHistory('account-1', '{"id":"a-1"}\n')
    mkdirSync(join(managedHomePath, 'sessions'), { recursive: true })
    writeFileSync(join(managedHomePath, 'sessions', 'session.json'), '{"legacy":1}', 'utf-8')
    blockSessionCopies(writeHistory('account-2', '{"id":"b-1"}\n'))
    await migrateManagedState()
    await waitForHistorySettled()
    expect(readFileSync(join(getRuntimeCodexHomePath(), 'history.jsonl'), 'utf-8')).toBe(
      '{"id":"a-1"}\n{"id":"b-1"}\n'
    )
    expect(existsSync(migrationMarkerPath())).toBe(false)
    writeFileSync(join(managedHomePath, 'sessions', 'session.json'), '{"legacy":2}', 'utf-8')
    await retryMigration()

    expect(readdirSync(runtimeSessionsDir).sort()).toEqual(['nested', 'session.json'])

    rmSync(join(runtimeSessionsDir, 'nested'))
    await retryMigration()

    expect(
      readFileSync(join(runtimeSessionsDir, 'session.orca-legacy-account-1.json'), 'utf-8')
    ).toBe('{"legacy":2}')
    expect(existsSync(migrationMarkerPath())).toBe(true)
  })

  it('never overwrites an existing preserved session copy', async () => {
    const runtimeSessionsDir = join(getRuntimeCodexHomePath(), 'sessions')
    mkdirSync(runtimeSessionsDir, { recursive: true })
    writeFileSync(join(runtimeSessionsDir, 'session.json'), '{"turns":[1]}', 'utf-8')
    const occupiedPreservedPath = join(runtimeSessionsDir, 'session.orca-legacy-account-1.json')
    writeFileSync(occupiedPreservedPath, '{"turns":["kept"]}', 'utf-8')
    const managedHomePath = createManagedAuth(
      testState.userDataDir,
      'account-1',
      '{"account":"managed"}\n'
    )
    mkdirSync(join(managedHomePath, 'sessions'), { recursive: true })
    writeFileSync(join(managedHomePath, 'sessions', 'session.json'), '{"turns":[1,2]}', 'utf-8')

    // The synchronous session pass must preserve collisions before history import settles.
    await migrateManagedState()

    expect(readFileSync(occupiedPreservedPath, 'utf-8')).toBe('{"turns":["kept"]}')
    expect(
      readFileSync(join(runtimeSessionsDir, 'session.orca-legacy-account-1-1.json'), 'utf-8')
    ).toBe('{"turns":[1,2]}')
    await waitForHistorySettled()
  })
})
