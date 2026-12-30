import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { gte } from 'semver'
import { z } from 'zod'
import { stableVersion } from './policy'
import { upgradeDirectory, verify } from '../../../shared/loupist/upgrade/compatibility'
import { syncDirectory, writeFileDurable } from '../../filesystem/durable-file-write'
import {
  isShipItRunningForBundleId,
  listProcessCommands
} from '../../../shared/desktop-distribution/macos/shipit-process-listing'
import { LOCAL_BUILD_COMPATIBILITY_CONTRACT } from '../../../shared/remote-runtime/orcad-distribution/local-build-compatibility-contract'
import { shipItRequestPath } from '../../updater/mac-install/shipit-leftover-recovery'

export function updateHandoff(userData: string, from: string, expected: string, digest?: string) {
  const nonce = randomUUID()
  const root = join(userData, upgradeDirectory)
  const path = join(root, 'handoff.json')
  return async (stage: 'requested' | 'ready' | 'uncertain' | 'rollback') => {
    if (stage === 'rollback') {
      await consumeHandoff(root, nonce)
      return
    }
    const created = await mkdir(root, { recursive: true, mode: 0o700 })
    const info = await lstat(root)
    verify(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0)
    if (created) {
      await syncDirectory(userData)
    }
    const payload = {
      channel: 'mac',
      from,
      expected,
      ...(digest && /^[a-f0-9]{64}$/.test(digest) ? { digest } : {}),
      nonce,
      at: Date.now(),
      stage
    }
    await writeFileDurable(join(root, randomUUID()), path, JSON.stringify(payload), 0o600)
  }
}

const handoff = z.lazy(() =>
  z.strictObject({
    channel: z.literal('mac'),
    expected: z.string().regex(stableVersion),
    from: z.string().regex(stableVersion),
    digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    nonce: z.uuid(),
    at: z.int().positive(),
    stage: z.enum(['requested', 'ready', 'uncertain'])
  })
)

type HandoffRecord = z.infer<typeof handoff>

async function readHandoff(root: string): Promise<HandoffRecord | null> {
  const file = join(root, 'handoff.json')
  const info = await lstat(root)
  verify(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0)
  const stat = await lstat(file)
  verify(stat.isFile() && stat.uid === info.uid && (stat.mode & 0o077) === 0)
  const data = stat.size <= 1024 ? await readFile(file, 'utf8') : ''
  try {
    return handoff.safeParse(JSON.parse(data)).data ?? null
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null
    }
    throw error
  }
}

async function consumeHandoff(root: string, nonce?: string): Promise<HandoffRecord | undefined> {
  const record = await readHandoff(root)
  if (nonce && record?.nonce !== nonce) {
    return undefined
  }
  await unlink(join(root, 'handoff.json'))
  await syncDirectory(root)
  return record ?? undefined
}

export type ReconcileUpdateDeps = {
  isInstallerActive?: () => Promise<boolean>
  hasPendingRequest?: () => Promise<boolean>
}

async function defaultIsInstallerActive(): Promise<boolean> {
  if (process.platform !== 'darwin') {
    return false
  }
  const listing = await listProcessCommands()
  // Unknown listing cannot prove ShipIt exited, so preserve the uncertain record.
  if (listing === null) {
    return true
  }
  return isShipItRunningForBundleId(listing, LOCAL_BUILD_COMPATIBILITY_CONTRACT.appId)
}

async function defaultHasPendingRequest(): Promise<boolean> {
  if (process.platform !== 'darwin') {
    return false
  }
  return access(shipItRequestPath(), constants.R_OK).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== 'ENOENT'
  )
}

export async function reconcileUpdate(
  userData: string,
  current: string,
  deps: ReconcileUpdateDeps = {}
): Promise<'installed' | 'interrupted' | 'uncertain' | 'handoff' | undefined> {
  const root = join(userData, upgradeDirectory)
  try {
    const record = await readHandoff(root)
    if (!record) {
      await consumeHandoff(root)
      return 'handoff'
    }
    if (gte(current, record.expected)) {
      await consumeHandoff(root, record.nonce)
      return 'installed'
    }
    const isActive = await (deps.isInstallerActive ?? defaultIsInstallerActive)()
    const hasRequest = await (deps.hasPendingRequest ?? defaultHasPendingRequest)()
    if (isActive || hasRequest) {
      return 'uncertain'
    }
    await consumeHandoff(root, record.nonce)
    return 'interrupted'
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    return 'handoff'
  }
}
