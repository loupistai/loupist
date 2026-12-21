import { randomUUID } from 'node:crypto'
import { readFile, unlink, lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { stableVersion } from './policy'
import { z } from 'zod'
import { upgradeDirectory, verify } from '../../../shared/loupist/upgrade/compatibility'
import { syncDirectory, writeFileDurable } from '../../filesystem/durable-file-write'

export function updateHandoff(userData: string, from: string, expected: string) {
  const nonce = randomUUID()
  const root = join(userData, upgradeDirectory)
  const path = join(root, 'handoff.json')
  return async (stage: 'requested' | 'ready' | 'uncertain') => {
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
    nonce: z.uuid(),
    at: z.int().positive(),
    stage: z.enum(['requested', 'ready', 'uncertain'])
  })
)
export async function reconcileUpdate(userData: string, current: string) {
  const root = join(userData, upgradeDirectory)
  const file = join(root, 'handoff.json')
  try {
    const info = await lstat(root)
    verify(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0)
    const stat = await lstat(file)
    verify(stat.isFile() && stat.uid === info.uid && (stat.mode & 0o077) === 0 && stat.size <= 1024)
    const record = handoff.parse(JSON.parse(await readFile(file, 'utf8')))
    if (record.expected !== current) {
      return 'interrupted'
    }
    await unlink(file)
    await syncDirectory(root)
    return 'installed'
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return
    }
    return 'handoff'
  }
}
