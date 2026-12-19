import { watchFile, unwatchFile } from 'node:fs'
import { programTarget } from './program-process'
import type { StoredProgram } from './program-view'
import type { Owner } from './program-runtime'

export type LoadPrograms = (
  owner: Owner
) => Promise<{ items: StoredProgram[]; save: () => Promise<void> }>
export type EnqueueProgram = <T>(scope: string, work: () => Promise<T>) => Promise<T>
export const programKey = (owner: Owner, id: string) => JSON.stringify([owner.scope, id])

export function revoke(p: StoredProgram) {
  delete p.approvedDigest
  delete p.pausedDigest
  delete p.background
}

export async function inspect(owner: Owner, item: StoredProgram) {
  try {
    const target = await programTarget(owner.cwd, item, true)
    return target.missingScript ? undefined : target
  } catch (error) {
    // A volume or network folder may still be mounting at login.
    return error instanceof Error && 'code' in error && error.code ? undefined : null
  }
}

export function programWatchers(
  load: LoadPrograms,
  enqueue: EnqueueProgram,
  disarm: (key: string) => void
) {
  const watchers = new Map<string, () => void>()
  function unwatch(owner: Owner, id: string) {
    const name = programKey(owner, id)
    watchers.get(name)?.()
    watchers.delete(name)
  }
  function watch(owner: Owner, item: StoredProgram, files: Set<string>) {
    const { id, approvedDigest } = item
    unwatch(owner, id)
    if (!files.size || !approvedDigest) {
      return
    }
    const name = programKey(owner, id)
    const dispose = () => files.forEach((file) => unwatchFile(file, check))
    const check = () => {
      void enqueue(owner.scope, async () => {
        if (watchers.get(name) !== dispose || !owner.current()) {
          return
        }
        const target = await inspect(owner, item)
        if (target === undefined || target?.digest === approvedDigest) {
          return
        }
        const { items, save } = await load(owner)
        const p = items.find((row) => row.id === id)
        if (!p || p.approvedDigest !== approvedDigest || watchers.get(name) !== dispose) {
          return
        }
        revoke(p)
        p.status = 'modified'
        disarm(name)
        await save()
        unwatch(owner, id)
      }).catch(() => {})
    }
    files.forEach((file) => watchFile(file, { persistent: false }, check))
    watchers.set(name, dispose)
  }
  return {
    unwatch,
    watch,
    close() {
      watchers.forEach((dispose) => dispose())
      watchers.clear()
    }
  }
}
