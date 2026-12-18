import { randomUUID } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { upgradeDirectory, verify } from '../../../shared/loupist/upgrade/compatibility'
import { syncDirectory, writeFileDurable } from '../../filesystem/durable-file-write'

export function updateHandoff(expected?: string) {
  const nonce = randomUUID()
  const userData = app.getPath('userData')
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
      from: app.getVersion(),
      expected,
      nonce,
      at: Date.now(),
      stage
    }
    await writeFileDurable(join(root, randomUUID()), path, JSON.stringify(payload), 0o600)
  }
}
