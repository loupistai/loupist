import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterAll, test, vi } from 'vitest'
import { buildWorker, workerDirectory } from './worker-directory.test-fixture'
import { key } from './contract'
import { registerProfileKnowledge, closeProfileReceipts } from './receipt-client'
import type { KnowledgeSession } from './knowledge-operations'
import type { WorldContext } from './graph/context'
import { profileStorage, retireStorage } from './storage/client'

let workerPath: string
let storageWorkerDir: string | undefined
let storageWorkerBuild: Promise<string> | undefined

function cleanupStorageWorker() {
  process.off('exit', cleanupStorageWorker)
  const dir = storageWorkerDir
  storageWorkerDir = undefined
  storageWorkerBuild = undefined
  if (dir) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

afterAll(async () => {
  await storageWorkerBuild?.catch(() => undefined)
  cleanupStorageWorker()
})

function ensureStorageWorker(): Promise<string> {
  if (!storageWorkerBuild) {
    const dir = workerDirectory('loupist-worker-')
    storageWorkerDir = dir
    process.once('exit', cleanupStorageWorker)
    const file = join(dir, 'storage.cjs')
    storageWorkerBuild = buildWorker('storage/loupist-worker-entry.ts', file).then(
      () => file,
      (error) => {
        cleanupStorageWorker()
        throw error
      }
    )
  }
  return storageWorkerBuild
}

vi.mock(import('../worker-threads/worker-thread-entry-path'), async (original) => ({
  ...(await original()),
  resolveWorkerThreadEntryPath: () => workerPath
}))

export const addonPath = resolve(
  process.env.LOUPIST_TEST_KNOWLEDGE_ADDON ??
    (process.platform === 'win32'
      ? `.cache/knowledge/win32-${process.arch}/knowledge.node`
      : '.cache/mac-local/native/knowledge.node')
)
export const nativeTest: ReturnType<typeof test.skipIf> = test.skipIf(
  !existsSync(addonPath) || !['darwin', 'win32'].includes(process.platform)
)
export function fixture(directory = workerDirectory('loupist-world-'), profileId = 'test') {
  const workspace = 'folder:example'
  const sessionId = 'desktop'
  const scope = {
    workspace,
    host: 'local',
    kind: 'project',
    view: 'world',
    owner: '["project","project"]',
    viewer: JSON.stringify([profileId, null, null, null]),
    sessionId
  } as const
  function start(missing = false): WorldContext {
    const client = registerProfileKnowledge<() => KnowledgeSession | undefined>(directory, {
      profileId,
      addonPath: missing ? join(directory, 'missing.node') : addonPath,
      addonSha256: createHash('sha256').update(readFileSync(addonPath)).digest('hex'),
      desktopSetup: true,
      current: (resolveSession) => resolveSession(),
      invalidate: () => {}
    })
    return {
      scope,
      profileId,
      client,
      signal: new AbortController().signal,
      check: () => {},
      identity: {
        actor: 'user',
        epoch: randomUUID(),
        ownerKind: 'project',
        sessionId,
        storeWorkspaceId: key('knowledge.workspace', workspace, undefined),
        principal: {
          workspaceId: workspace,
          hostId: 'local',
          projectId: 'project',
          viewerId: 'a'.repeat(64),
          callerKey: 'desktop'
        }
      }
    }
  }
  async function prepare() {
    workerPath = await ensureStorageWorker()
  }
  async function close() {
    await closeProfileReceipts(directory)
    await retireStorage(directory)
    rmSync(directory, { recursive: true, force: true })
  }
  return { directory, scope, start, prepare, close }
}

export async function openStorage(directory: string) {
  const worker = await ensureStorageWorker()
  return profileStorage(directory, () => new Worker(worker, { workerData: { directory } }))
}
