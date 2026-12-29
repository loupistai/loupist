import { storageUnavailable } from '../../shared/loupist/domain-error'
import { lstat, realpath, stat } from 'node:fs/promises'
import { win32 } from 'node:path'
import { isMainThread, workerData } from 'node:worker_threads'
import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import { profileKey } from '../../shared/loupist/upgrade/compatibility'
import { loadWindowsSecurityAsync } from '../../shared/secure-storage/windows-security-addon'

const tails = {
  'profile-database': [],
  'desktop-knowledge': [],
  'knowledge-provision': ['loupist'],
  'knowledge-worker': ['loupist', 'knowledge-v1.sqlite']
}
type Stage = keyof typeof tails
const reported = new Set<Stage>()

export function profileWorkerData(directory: string) {
  return { directory, windowsStore: isMainThread && process.windowsStore === true }
}

async function matchesStorePath(path: string, actual: string, stage: Stage) {
  const security = await loadWindowsSecurityAsync()
  if ('error' in security) {
    return false
  }
  const { currentPackageAppData, pinPath } = security.addon
  const roots = currentPackageAppData?.()
  if (!pinPath || !roots || !/^JunhoYoon\.Loupist_[a-z0-9]{13}$/.test(roots.family)) {
    return false
  }
  const { roaming, local, family } = roots
  if (
    ![roaming, local].every((root) => /^[a-z]:\\/i.test(root) && win32.normalize(root) === root)
  ) {
    return false
  }
  const profiles = win32.join(roaming, `${product.slug}-desktop`, 'profiles')
  const id = win32.relative(profiles, path).split('\\')[0]
  if (!profileKey.test(id) || path !== win32.join(profiles, id, ...tails[stage])) {
    return actual === path
  }
  const projected = win32.join(local, 'Packages', family, 'LocalCache', 'Roaming')
  const suffix = win32.relative(roaming, path)
  if (actual !== win32.join(projected, suffix)) {
    return false
  }

  // Pin both chains without following reparse points while comparing the virtual and physical views.
  const held = new Map<string, NonNullable<ReturnType<typeof pinPath>>>()
  try {
    for (const endpoint of [path, actual]) {
      const chain: string[] = []
      for (let at = endpoint; at !== win32.dirname(at); at = win32.dirname(at)) {
        chain.unshift(at)
      }
      for (const name of chain) {
        if (!held.has(name)) {
          const lease = pinPath(name, name !== endpoint || stage !== 'knowledge-worker', false)
          if (!lease) {
            return false
          }
          held.set(name, lease)
        }
      }
    }
    if ((await realpath(actual)) !== actual) {
      return false
    }
    let logical = roaming
    let physical = projected
    for (const component of suffix.split('\\')) {
      logical = win32.join(logical, component)
      physical = win32.join(physical, component)
      const [left, right, followed, target] = await Promise.all([
        lstat(logical, { bigint: true }),
        lstat(physical, { bigint: true }),
        stat(logical, { bigint: true }),
        stat(physical, { bigint: true })
      ])
      if (
        left.ino === 0n ||
        left.isSymbolicLink() ||
        right.isSymbolicLink() ||
        held.get(logical)?.ino !== left.ino ||
        held.get(physical)?.ino !== right.ino ||
        ![right, followed, target].every((file) => file.dev === left.dev && file.ino === left.ino)
      ) {
        return false
      }
    }
    return true
  } finally {
    for (const lease of held.values()) {
      lease.close()
    }
  }
}

export async function profilePathMatches(path: string, stage: Stage) {
  try {
    const actual = await realpath(path)
    const store =
      process.platform === 'win32' &&
      (isMainThread ? process.windowsStore === true : workerData?.windowsStore === true)
    if (store ? await matchesStorePath(path, actual, stage) : actual === path) {
      return true
    }
  } catch {
    // Filesystem errors may contain personal paths. Report only the failed boundary.
  }
  if (!reported.has(stage)) {
    reported.add(stage)
    console.error('[Loupist] Profile path verification failed', {
      code: 'profile_path_mismatch',
      stage
    })
  }
  return false
}

export async function requireProfilePath(path: string, stage: Stage) {
  if (process.platform === 'win32') {
    const security = await loadWindowsSecurityAsync()
    const store = isMainThread ? process.windowsStore : workerData?.windowsStore
    if (
      'error' in security ||
      (store && (!security.addon.pinPath || !security.addon.currentPackageAppData))
    ) {
      throw storageUnavailable('windows_security_addon')
    }
  }
  if (!(await profilePathMatches(path, stage))) {
    throw storageUnavailable('profile_path')
  }
}
