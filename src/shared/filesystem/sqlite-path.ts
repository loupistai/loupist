import type { PathLike } from 'node:fs'
import { win32 } from 'node:path'

// SQLite opens its own sidecars outside Node's long-path handling. Keep the caller's key unchanged.
export function sqlitePath<T extends PathLike>(path: T, platform = process.platform): T | string {
  if (
    platform !== 'win32' ||
    typeof path !== 'string' ||
    !/^[a-z]:[\\/]/i.test(path) ||
    path.slice(2).includes(':') ||
    /[. ](?:[\\/]|$)/.test(path)
  ) {
    return path
  }
  return win32.toNamespacedPath(path)
}
