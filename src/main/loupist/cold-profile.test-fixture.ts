// @orca-isolated-worker -- Each suite owns the storage entry mock and native execution count.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, test, vi } from 'vitest'
import { knowledgeAddonPath } from '../../shared/loupist/knowledge-addon-path'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import { profileWorkerData } from './profile-path'
import { workerPaths } from './test-workers.test-fixture'
import { workerDirectory } from './worker-directory.test-fixture'
import { key } from './contract'
import { registerProfileKnowledge, closeProfileReceipts } from './receipt-client'
import type { KnowledgeSession } from './knowledge-operations'
import type { WorldContext } from './graph/context'
import { profileStorage, retireStorage } from './storage/client'

vi.mock(import('../worker-threads/worker-thread-entry-path'), async (original) => ({
  ...(await original()),
  resolveWorkerThreadEntryPath: () => workerPaths.storage
}))

export const addonPath = resolve(
  process.env.LOUPIST_TEST_KNOWLEDGE_ADDON ?? knowledgeAddonPath(process.platform, process.arch)
)
let digest: string | undefined
export function addonSha256() {
  return (digest ??= createHash('sha256').update(readFileSync(addonPath)).digest('hex'))
}

let executed = 0
export function nativeTest(
  name: string,
  run: () => Promise<void>,
  options: { timeout?: number; macOnly?: boolean } = {}
) {
  const supported = ['darwin', 'win32'].includes(process.platform)
  const skip = options.macOnly
    ? process.platform !== 'darwin'
    : !supported && !process.env.LOUPIST_TEST_KNOWLEDGE_ADDON
  test.skipIf(skip)(
    name,
    async () => {
      if (!supported || !existsSync(addonPath)) {
        throw new Error(
          `Build the matching Knowledge add-on with pnpm loupist:knowledge:build (${addonPath})`
        )
      }
      addonSha256()
      await run()
      executed++
    },
    options.timeout
  )
}
afterAll(() => {
  if (executed) {
    console.log(
      '[Loupist] Knowledge',
      JSON.stringify({
        executed,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        abi: process.versions.modules,
        napi: process.versions.napi,
        addonPath,
        addonSha256: addonSha256()
      })
    )
  }
})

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
      addonSha256: addonSha256(),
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
  async function close() {
    await closeProfileReceipts(directory)
    await retireStorage(directory)
    rmSync(directory, { recursive: true, force: true })
  }
  return { directory, scope, start, close }
}

export async function openStorage(directory: string) {
  return profileStorage(directory, () =>
    spawnWorkerThread(workerPaths.storage, {
      name: 'loupist-storage',
      workerData: profileWorkerData(directory)
    })
  )
}
