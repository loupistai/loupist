import { watch as watchDirectory, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import { programTarget } from './program-process'
import { revoke, type StoredProgram } from './program-view'
export { revoke }
import type { Owner } from './program-runtime'

export type LoadPrograms = (
  owner: Owner,
  bookkeeping?: boolean
) => Promise<{
  items: StoredProgram[]
  save: () => Promise<void>
  checkEdit: (id: string) => Promise<void>
}>
export type EnqueueProgram = <T>(owner: Owner, work: () => Promise<T>) => Promise<T>
export const programKey = (owner: Owner, id: string) => JSON.stringify([owner.scope, id])

export async function inspect(owner: Owner, item: StoredProgram) {
  try {
    const target = await programTarget(owner.cwd, item, true)
    return target.missingScript ? undefined : target
  } catch (error) {
    // A volume or network folder may still be mounting at login.
    return error instanceof Error && 'code' in error && error.code ? undefined : null
  }
}

// Editors often replace a file by rename. Keep listening for its name in the parent.
function watchInputs(files: Set<string>, check: () => Promise<void>) {
  const names = new Map<string, Set<string>>()
  const folded = (name: string) => name.normalize().toLowerCase()
  for (const file of files) {
    const dir = dirname(file)
    const group = names.get(dir) ?? new Set<string>()
    names.set(dir, group)
    group.add(folded(basename(file)))
  }
  const handles = new Map<string, FSWatcher>()
  let attempts = 0
  let retry: NodeJS.Timeout | undefined
  let timer: NodeJS.Timeout | undefined
  let checking = false
  let dirty = false
  let closed = false
  const changed = () => {
    dirty = true
    if (!closed && !checking && !timer) {
      timer = setTimeout(() => {
        timer = undefined
        checking = true
        dirty = false
        void check()
          .catch(() => {
            console.warn('[Loupist] Could not verify approved program files.')
          })
          .finally(() => {
            checking = false
            if (dirty) {
              changed()
            }
          })
      }, 120)
      timer.unref()
    }
  }
  function reconnect(dir: string) {
    handles.get(dir)?.close()
    handles.delete(dir)
    if (closed || retry) {
      return
    }
    if (!attempts) {
      console.warn('[Loupist] Program file monitoring interrupted. Reconnecting.')
      changed()
    }
    retry = setTimeout(
      () => {
        retry = undefined
        connect()
        if (handles.size === names.size) {
          attempts = 0
          changed()
        }
      },
      Math.min(60000, 1000 * 2 ** Math.min(6, attempts++))
    )
    retry.unref()
  }
  function connect() {
    for (const [dir, group] of names) {
      if (handles.has(dir)) {
        continue
      }
      try {
        const handle = watchDirectory(dir, { persistent: false }, (event, name) => {
          if (event === 'rename' && name && folded(name) === folded(basename(dir))) {
            reconnect(dir)
          } else if (!name || group.has(folded(name))) {
            changed()
          }
        })
        handle.on('error', () => reconnect(dir))
        handles.set(dir, handle)
      } catch {
        reconnect(dir)
      }
    }
  }
  connect()
  // Cover edits between the last launch check and the OS starting to deliver events.
  changed()
  return () => {
    closed = true
    clearTimeout(timer)
    clearTimeout(retry)
    handles.forEach((handle) => handle.close())
    handles.clear()
  }
}

export function programWatchers(
  load: LoadPrograms,
  enqueue: EnqueueProgram,
  disarm: (key: string) => void
) {
  const watchers = new Map<string, { dispose: () => void; owner: Owner }>()
  let closed = false
  function unwatch(owner: Owner, id: string) {
    const name = programKey(owner, id)
    watchers.get(name)?.dispose()
    watchers.delete(name)
  }
  function watch(owner: Owner, item: StoredProgram, files: Set<string>) {
    const { id, approvedDigest } = item
    unwatch(owner, id)
    if (closed || !files.size || !approvedDigest) {
      return
    }
    const name = programKey(owner, id)
    const dispose = watchInputs(files, () =>
      enqueue(owner, async () => {
        if (watchers.get(name)?.dispose !== dispose || !owner.current()) {
          return
        }
        const target = await inspect(owner, item)
        if (target === undefined || target?.digest === approvedDigest) {
          return
        }
        const { items, save } = await load(owner)
        const p = items.find((row) => row.id === id)
        if (!p || p.approvedDigest !== approvedDigest || watchers.get(name)?.dispose !== dispose) {
          return
        }
        revoke(p)
        p.status = 'modified'
        disarm(name)
        await save()
        unwatch(owner, id)
      })
    )
    watchers.set(name, { owner, dispose })
  }
  return {
    unwatch,
    watch,
    watching: () => watchers.size > 0,
    prune() {
      for (const [key, entry] of watchers) {
        if (!entry.owner.current()) {
          entry.dispose()
          watchers.delete(key)
        }
      }
    },
    close() {
      closed = true
      watchers.forEach(({ dispose }) => dispose())
      watchers.clear()
    }
  }
}
