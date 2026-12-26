import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export function workerDirectory(prefix: string) {
  // Windows workers resolve the security add-on from their checkout two levels up.
  const parent = process.platform === 'win32' ? resolve('.tmp') : tmpdir()
  if (process.platform === 'win32') {
    mkdirSync(parent, { recursive: true })
  }
  return realpathSync(mkdtempSync(join(parent, prefix)))
}
