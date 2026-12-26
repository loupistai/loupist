import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { checkDatabasePath } from '../sqlite-format'
import { pageId } from '../../../shared/loupist/lens-page'

export const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
export function directory(path: string, create = true) {
  if (!isAbsolute(path)) {
    throw new LoupistDomainError('invalid_lens_path')
  }
  let info = stat(path)
  if (!info) {
    if (!create) {
      return false
    }
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if (!stat(path)) {
        throw error
      }
    }
    info = stat(path)
  }
  if (!info?.isDirectory()) {
    throw new LoupistDomainError('unsafe_lens_directory')
  }
  return true
}

export function lensRoot(path: string, create = true) {
  return (
    directory(dirname(dirname(path)), create) &&
    directory(dirname(path), create) &&
    directory(path, create)
  )
}

export const pageKinds = ['entity', 'theme', 'thesis', 'method', 'comparison', 'note']

export function prepareLensIndex(root: string) {
  lensRoot(root)
  directory(join(root, '.local'))
  const path = join(root, '.local', 'index.sqlite')
  checkDatabasePath(path)
  return path
}

export function readFile(path: string) {
  const file = stat(path)
  if (!file) {
    return
  }
  if (!file.isFile() || file.nlink !== 1) {
    throw new LoupistDomainError('unsafe_lens_file')
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
}

function replace(path: string, text: string, before: string | null = null) {
  const tmp = join(dirname(path), `.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true })
    const prior = readFile(path)
    if ((prior === undefined ? null : digest(prior)) !== before) {
      throw new LoupistDomainError('lens_file_changed')
    }
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function safePath(path: string) {
  const match = /^pages\/(.+)\.md$/.exec(path)
  if (match) {
    return pageId.safeParse(match[1]).success
  }
  return /^(manifest\.json|meta\/(rules\.md|access\.json|citations\.json|checks\.json|legacy\.jsonl|evolution\.jsonl|revisions\/[a-f0-9]{64}\.jsonl|suggestions\/[a-f0-9]{64}\.json))$/.test(
    path
  )
}

type Write = { path: string; before: string | null; after: string | null }
export type FileTree = Map<string, string>

function target(root: string, path: string) {
  if (!safePath(path) || !lensRoot(root, false)) {
    throw new LoupistDomainError('invalid_lens_journal')
  }
  let parent = root
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part)
    if (!directory(parent, false)) {
      throw new LoupistDomainError('invalid_lens_journal')
    }
  }
  return join(root, path)
}

export function commit(root: string, original?: FileTree, changed?: FileTree): string[] {
  const journal = join(root, '.transaction.json')
  const writes: Write[] = []
  if (original && changed) {
    for (const path of new Set([...original.keys(), ...changed.keys()])) {
      const before = original.get(path)
      const after = changed.get(path)
      if (before === after) {
        continue
      }
      writes.push({
        path,
        before: before === undefined ? null : digest(before),
        after: after ?? null
      })
    }
  } else {
    const recorded = readFile(journal)
    if (recorded === undefined) {
      return []
    }
    writes.push(
      ...z
        .array(
          z.strictObject({
            path: z.string(),
            before: z.string().nullable(),
            after: z.string().nullable()
          })
        )
        .parse(JSON.parse(recorded))
    )
  }
  if (!writes.length) {
    if (!original) {
      throw new LoupistDomainError('invalid_lens_journal')
    }
    return []
  }
  // A rejected first edit must not leave what looks like an unversioned library.
  lensRoot(root)
  const directories = ['pages', 'meta', 'meta/revisions', 'meta/suggestions']
  for (const path of [...directories, ...pageKinds.map((kind) => `pages/${kind}`)]) {
    directory(join(root, path))
  }
  // A recorder survives process death. Never roll it over a subsequent external edit.
  const pending = writes.filter(({ path, before, after }) => {
    const current = readFile(target(root, path))
    if ((current ?? null) === after) {
      return false
    }
    if ((current === undefined ? null : digest(current)) !== before) {
      throw new LoupistDomainError('lens_file_changed')
    }
    return true
  })
  if (original) {
    replace(journal, JSON.stringify(writes))
  }
  for (const { path, after, before } of pending) {
    const destination = target(root, path)
    if (after === null) {
      const current = readFile(destination)
      if (current !== undefined && digest(current) !== before) {
        throw new LoupistDomainError('lens_file_changed')
      }
      rmSync(destination, { force: true })
    } else {
      replace(destination, after, before)
    }
  }
  rmSync(journal)
  return pending.filter((write) => write.after === null).map((write) => write.path)
}
