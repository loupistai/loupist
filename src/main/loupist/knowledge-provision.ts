import { atStorageStage } from './storage/stage'
import { requireProfilePath } from './profile-path'
import { randomUUID } from 'node:crypto'
import { pinKnowledgeFile } from './knowledge-files'
import { createWindowsCredentialStage } from '../../shared/secure-storage/windows-credential-file-io'
import { lstatSync } from 'node:fs'
import { link, lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'
import { sqlitePath } from '../../shared/filesystem/sqlite-path'
import { decodeKnowledgeReply, loadKnowledgeAddon } from './knowledge-addon'
import {
  removeFileWithWindowsRetry,
  retryWindowsRenameWithBackoff
} from '../../shared/file-write/windows-retry-file-operations'
import type { Provision } from './knowledge-operations'
import { requireThat } from './contract'
import { openKnowledgeNative } from './knowledge-native'

async function createPrivate(path: string) {
  if (process.platform === 'win32') {
    requireThat(await createWindowsCredentialStage(path, Buffer.alloc(0), true), 'unavailable')
  } else {
    await (await open(path, 'wx', 0o600)).close()
  }
}

async function openAndClose(storePath: string, provision: Provision) {
  const owner = await openKnowledgeNative({
    addonPath: provision.addonPath,
    addonSha256: provision.addonSha256,
    storePath,
    create: true,
    current: () => undefined
  })
  owner.close()
}

function identity(path: string) {
  const lease = pinKnowledgeFile(path, false, true)
  try {
    if (lease.ino === undefined) {
      return
    }
    const file = lstatSync(path, { bigint: true })
    requireThat(file.ino === lease.ino && file.size > 0n, 'unavailable')
    lease.check()
    return file
  } finally {
    lease.close()
  }
}

// The initializer must close its SQLite session before returning.
export async function publishKnowledgeFile(
  path: string,
  provision: Provision,
  live: () => boolean,
  initialize: (temp: string) => Promise<void>
) {
  const session = randomUUID()
  const temp = `${path}.${session}`
  try {
    await createPrivate(temp)
  } catch (error) {
    atStorageStage(error, 'file_creation')
  }
  let moved = false
  try {
    requireThat(live(), 'denied')
    await initialize(temp)
    const expected = identity(temp)
    requireThat(expected, 'unavailable')
    if (process.platform === 'win32') {
      const { dispatch } = await loadKnowledgeAddon(provision.addonPath, provision.addonSha256)
      const command = JSON.stringify({
        session,
        command: { op: 'publish', path: sqlitePath(path) }
      })
      moved = await retryWindowsRenameWithBackoff(() => {
        const target = pinKnowledgeFile(path, false, true)
        try {
          const source = identity(temp)
          requireThat(source?.dev === expected.dev && source.ino === expected.ino, 'unavailable')
          requireThat(live(), 'denied')
          const code = target.ino === undefined ? decodeKnowledgeReply(dispatch(command)) : 'EEXIST'
          if (code !== null) {
            throw Object.assign(new Error('Knowledge publication failed'), { code })
          }
          return true
        } finally {
          target.close()
        }
      })
    } else {
      if (identity(path)) {
        throw Object.assign(new Error('Knowledge publication failed'), { code: 'EEXIST' })
      }
      requireThat(live(), 'denied')
      await link(temp, path)
    }
    return expected
  } catch (error) {
    atStorageStage(error, 'publication')
  } finally {
    if (!moved) {
      removeFileWithWindowsRetry(temp)
    }
  }
}

// Only a new, private temporary file may be initialized. The published store opens without CREATE.
export async function prepareKnowledgeFile(
  directory: string,
  provision: Provision,
  live: () => boolean
) {
  const folder = join(directory, 'loupist')
  const base = await lstat(folder)
  const uid = process.getuid?.()
  requireThat(
    !isMainThread &&
      ['darwin', 'win32'].includes(process.platform) &&
      provision.desktopSetup &&
      live() &&
      base.isDirectory() &&
      (process.platform === 'win32' ||
        (uid !== undefined && base.uid === uid && (base.mode & 0o7777) === 0o700)),
    'unavailable'
  )
  await requireProfilePath(folder, 'knowledge-provision')
  const path = join(folder, 'knowledge-v1.sqlite')
  const expected =
    identity(path) ??
    (await publishKnowledgeFile(path, provision, live, (temp) => openAndClose(temp, provision)))
  const addon = await lstat(provision.addonPath, { bigint: true })
  return () => {
    const loaded = lstatSync(provision.addonPath, { bigint: true })
    const file = lstatSync(path, { bigint: true })
    requireThat(
      loaded.isFile() &&
        loaded.nlink === 1n &&
        loaded.dev === addon.dev &&
        loaded.ino === addon.ino &&
        loaded.ctimeNs === addon.ctimeNs &&
        file.isFile() &&
        file.nlink === 1n &&
        file.dev === expected.dev &&
        file.ino === expected.ino,
      'unavailable'
    )
    requireThat(live(), 'denied')
  }
}
