import { build } from 'esbuild'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { installFakeAppEnvironment } from '../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import { getDefaultWorkspaceSession } from '../../shared/orca-profiles/constants'
import { profileStateDatabaseFile } from '../../shared/orca-profiles/profile-state-storage-paths'
import type { Store } from './loading-store/store'
import { initDataPath } from './loading-store/user-data-path'
import { profileStatePreMigrationBackupPath } from './profile-state/backup/profile-state-pre-migration-backup'
import { createLiveProfileStateStore } from './profile-state/startup/profile-state-live-store-factory'
import type { ProfileStateStoreFactoryOptions } from './profile-state/startup/profile-state-store-factory'

let bundleRoot: string
const roots = new Set<string>()
const stores = new Set<Store>()

beforeAll(async () => {
  bundleRoot = mkdtempSync(join(tmpdir(), 'loupist-onboarding-workers-'))
  await build({
    entryPoints: {
      writer: 'src/main/persistence/profile-state/writer/profile-state-writer-worker-entry.ts',
      backup: 'src/main/persistence/profile-state/backup/profile-state-backup-worker-entry.ts'
    },
    outdir: bundleRoot,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  })
})

afterEach(async () => {
  await Promise.all([...stores].map((store) => store.freezeWritesAsync()))
  stores.clear()
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.clear()
})

afterAll(() => rmSync(bundleRoot, { recursive: true, force: true }))

function profile(): ProfileStateStoreFactoryOptions {
  const userDataPath = mkdtempSync(join(tmpdir(), 'loupist-onboarding-home-'))
  roots.add(userDataPath)
  installFakeAppEnvironment({ getPath: () => userDataPath })
  initDataPath()
  return {
    userDataPath,
    profileId: 'onboarding-cohort',
    dataFile: join(userDataPath, 'orca-data.json'),
    databaseFile: profileStateDatabaseFile(userDataPath),
    storageAuthority: 'desktop'
  }
}

async function start(options: ProfileStateStoreFactoryOptions): Promise<Store> {
  const { store } = await createLiveProfileStateStore(
    { ...options, initializeHomeWorkspace: true },
    { workerPath: join(bundleRoot, 'writer.cjs'), backupWorkerPath: join(bundleRoot, 'backup.cjs') }
  )
  stores.add(store)
  return store
}

async function close(store: Store): Promise<void> {
  await store.flushAsync()
  await store.freezeWritesAsync()
  stores.delete(store)
}

it('reserves a fresh My Research folder without adopting existing files or reseeding on restart', async () => {
  const options = profile()
  const projects = join(dirname(options.dataFile), 'loupist', 'workspaces')
  const original = join(projects, 'my-research')
  mkdirSync(original, { recursive: true })
  writeFileSync(join(original, 'private.txt'), 'existing')
  const fresh = await start(options)
  const [repo] = fresh.getRepos()
  const path = join(projects, 'my-research 2')
  expect(repo).toMatchObject({ kind: 'folder', path })
  expect(readdirSync(path)).toEqual([])
  await close(fresh)

  const reopened = await start(options)
  expect(reopened.getRepos()).toMatchObject([{ id: repo.id, kind: 'folder', path }])
  expect(reopened.getWorkspaceSession('local').activeWorktreeId).toBe(`${repo.id}::${path}`)
  expect(readdirSync(projects).sort()).toEqual(['my-research', 'my-research 2'])
  expect(readFileSync(join(original, 'private.txt'), 'utf-8')).toBe('existing')
})

it('preserves the original home folder and active workspace through migration and restart', async () => {
  const options = profile()
  const home = dirname(options.dataFile)
  const repo = {
    id: 'original',
    path: home,
    kind: 'folder',
    displayName: '~',
    addedAt: 1,
    badgeColor: '#737373'
  }
  const session = { activeRepoId: repo.id, activeWorktreeId: `original::${home}` }
  writeFileSync(
    options.dataFile,
    JSON.stringify({
      schemaVersion: 1,
      repos: [repo],
      settings: { workspaceDir: join(home, 'custom') },
      workspaceSession: { ...getDefaultWorkspaceSession(), ...session }
    })
  )

  const backup = profileStatePreMigrationBackupPath(options.databaseFile)
  async function launchAndReadBackup(): Promise<Buffer> {
    const store = await start(options)
    expect(store.getRepos()).toMatchObject([repo])
    expect(store.getWorkspaceSession('local')).toMatchObject(session)
    expect(store.getSettings().workspaceDir).toBe(join(home, 'custom'))
    await close(store)
    return readFileSync(backup)
  }
  const snapshot = await launchAndReadBackup()
  expect((await launchAndReadBackup()).equals(snapshot)).toBe(true)
  expect(existsSync(join(home, 'loupist', 'workspaces'))).toBe(false)
  expect(existsSync(join(home, 'Loupist Home'))).toBe(false)
  expect(existsSync(join(home, 'orca'))).toBe(false)
  expect(existsSync(join(home, 'Orca Home'))).toBe(false)
})
