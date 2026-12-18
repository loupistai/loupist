import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { verify, older, indexFile } from './compatibility'
import formats from './formats.json'
export function entry(path: string, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat) {
    verify(
      (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
        (process.platform === 'win32' || stat.uid === process.getuid?.())
    )
  }
  return stat
}

export function list(path: string): string[] {
  return entry(path, true) ? readdirSync(path).sort() : []
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function metadata(path: string): Record<string, unknown> | undefined {
  const stat = entry(path)
  if (!stat) {
    return
  }
  verify(stat.size <= 16 * 1024 * 1024)
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  verify(record(value))
  return value
}

export function populated(path: string): boolean {
  return list(path).some((name) => {
    const child = join(path, name)
    if (lstatSync(child).isDirectory()) {
      return populated(child)
    }
    return !!entry(child)
  })
}

export function profileIndex(root: string, ledger?: Record<string, unknown>) {
  let repair = false
  const copies = [indexFile, `${indexFile}.bak`].map((name) => {
    const path = join(root, name)
    const stat = entry(path)
    if (!stat) {
      return
    }
    verify(stat.size <= 16 * 1024 * 1024)
    let value: unknown
    try {
      value = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error
      }
    }
    const copy = record(value) ? value : undefined
    if (copy?.schemaVersion !== undefined) {
      if (older(copy.schemaVersion, formats.index)) {
        repair = true
      } else {
        verify(
          !older(copy.generation, formats.generation) && copy.upgradeSession === ledger?.session
        )
      }
    }
    if (
      !copy?.schemaVersion ||
      !Array.isArray(copy.profiles) ||
      !copy.profiles.some((p) => p?.id === copy.activeProfileId)
    ) {
      repair = true
      return
    }
    return copy
  })
  const index = copies[0] ?? copies[1]
  verify(index || !repair)
  return { index, repair }
}
