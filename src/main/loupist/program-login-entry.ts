import { lstat, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { durableWriteTempPath, writeFileDurableIfCurrent } from '../filesystem/durable-file-write'

export type LoginSource = 'programs' | 'automations'

export async function readLoginEntry(file: string) {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return undefined
  })
  if (!info) {
    return undefined
  }
  if (!info.isFile() || info.nlink !== 1 || info.size > 8192) {
    throw new Error('Invalid Loupist login entry.')
  }
  return readFile(file, 'utf8')
}

export function loginMarker(root: string, source: LoginSource) {
  return join(root, `loupist-${source}-login.json`)
}

export function createLoginEnrollment() {
  let writing = Promise.resolve()
  return (request: {
    enabled: boolean
    source: LoginSource
    root: string
    owner: string
    current: () => boolean
    registered: () => boolean
    configure: (enabled: boolean) => Promise<void>
  }) => {
    const { source, root, owner, enabled, current } = request
    function check() {
      if (!current()) {
        throw new Error('Login restoration is unavailable for this profile.')
      }
    }
    const task = writing.then(async () => {
      check()
      const marker = loginMarker(root, source)
      const other = await readLoginEntry(
        loginMarker(root, source === 'programs' ? 'automations' : 'programs')
      )
      const saved = await readLoginEntry(marker)
      if ((saved !== undefined && saved !== owner) || (other !== undefined && other !== owner)) {
        throw new Error('Another installation owns this login entry.')
      }
      if (!enabled && !saved) {
        return
      }
      check()
      if (!saved && !other && request.registered()) {
        throw new Error('Loupist is already configured to open at login.')
      }
      if (!saved) {
        // Persist ownership first. A crash during OS registration must leave a removable entry.
        if (
          !(await writeFileDurableIfCurrent(
            durableWriteTempPath(marker),
            marker,
            owner,
            current,
            0o600
          ))
        ) {
          throw new Error('Profile changed.')
        }
      }
      check()
      if (enabled || !other) {
        await request.configure(enabled)
      }
      if (!enabled) {
        check()
        await unlink(marker)
      }
    })
    writing = task.catch(() => {})
    return task
  }
}
