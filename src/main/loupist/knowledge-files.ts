import { lstatSync, realpathSync } from 'node:fs'
import { dirname, win32 } from 'node:path'
import {
  loadWindowsSecurity,
  type WindowsSecurity
} from '../../shared/secure-storage/windows-security-addon'
import {
  findPrivateDaclViolation,
  findSecureDaclViolation
} from '../../shared/secure-storage/windows-secure-dacl'
import { requireThat } from './contract'

const suffixes = ['-wal', '-shm', '-journal']
type Lease = NonNullable<ReturnType<NonNullable<WindowsSecurity['addon']['pinPath']>>>

export function pinWindowsDatabase(
  path: string,
  security: WindowsSecurity,
  addon = false,
  optional = false
) {
  const {
    userSid,
    addon: { pinPath }
  } = security
  requireThat(pinPath && /^[a-z]:\\/i.test(path) && !path.slice(2).includes(':'), 'unavailable')
  const nativePath = (name: string) => (name.length >= 260 ? win32.toNamespacedPath(name) : name)
  const held: Lease[] = []
  function close() {
    while (held.length) {
      held.pop()!.close()
    }
  }
  const parent = win32.dirname(path)
  function admit(name: string, directory: boolean, privatePath: boolean, required = true) {
    const lease = pinPath!(nativePath(name), directory, addon && !directory)
    requireThat(lease || !required, 'unavailable')
    if (lease) {
      held.push(lease)
      if (privatePath) {
        requireThat(
          lease.owner === userSid &&
            !(directory
              ? findSecureDaclViolation(lease.dacl, userSid, true)
              : findPrivateDaclViolation(lease.dacl, userSid)),
          'unavailable'
        )
      }
    }
    return lease
  }
  try {
    const chain: string[] = []
    for (let at = parent; win32.dirname(at) !== at; at = win32.dirname(at)) {
      chain.unshift(at)
    }
    requireThat(chain.length, 'unavailable')
    for (const item of chain) {
      admit(item, true, !addon && item === parent)
    }
    const main = admit(path, false, !addon, !optional)
    function check() {
      if (addon) {
        return
      }
      for (const suffix of suffixes) {
        const side = pinPath!(nativePath(path + suffix), false, false)
        if (side) {
          try {
            requireThat(
              main && side.owner === userSid && !findPrivateDaclViolation(side.dacl, userSid),
              'unavailable'
            )
          } finally {
            side.close()
          }
        }
      }
    }
    check()
    return { close, check, ino: main?.ino }
  } catch (error) {
    close()
    throw error
  }
}

export function pinKnowledgeFile(path: string, addon = false, optional = false) {
  if (process.platform === 'win32') {
    const security = loadWindowsSecurity()
    requireThat(!('error' in security), 'unavailable')
    const held = pinWindowsDatabase(path, security, addon, optional)
    try {
      requireThat(
        lstatSync(path, { bigint: true, throwIfNoEntry: false })?.ino === held.ino,
        'unavailable'
      )
      return held
    } catch (error) {
      held.close()
      throw error
    }
  }
  const uid = process.getuid?.()
  const parent = dirname(path)
  const dir = lstatSync(parent)
  requireThat(
    uid !== undefined &&
      dir.isDirectory() &&
      dir.uid === uid &&
      (dir.mode & 0o7777) === 0o700 &&
      realpathSync(parent) === parent,
    'unavailable'
  )
  const main = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  requireThat(optional || main, 'unavailable')
  function check() {
    for (const suffix of ['', ...suffixes]) {
      const file = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false })
      if (!suffix) {
        requireThat(file?.dev === main?.dev && file?.ino === main?.ino, 'unavailable')
      }
      if (file) {
        requireThat(
          main &&
            file.isFile() &&
            file.nlink === 1n &&
            file.uid === BigInt(uid!) &&
            (file.mode & 0o7777n) === 0o600n,
          'unavailable'
        )
      }
    }
  }
  check()
  return { close: () => {}, check, ino: main?.ino }
}
