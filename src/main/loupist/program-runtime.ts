import { draining } from './updates/drain'
import { watchFile, unwatchFile } from 'node:fs'
import type { Program } from '../../shared/rpc-contract/program-params'
import { requireThat } from './contract'
import { launch, programTarget } from './program-process'
import { nextTime, programClock } from './program-schedule'
import type { StoredProgram } from './program-view'
import type { Access } from './workspace-access'

export type Owner = Pick<Access, 'scope' | 'workspace' | 'cwd' | 'current'>
type Active = {
  owner: Owner
  item: Program
  digest: string
  next?: number
  child?: ReturnType<typeof launch>
}

export function programRuntime(
  load: (owner: Owner) => Promise<{ items: StoredProgram[]; save: () => Promise<void> }>,
  enqueue: <T>(scope: string, work: () => Promise<T>) => Promise<T>,
  changed: (workspace: string) => void
) {
  const active = new Map<string, Active>()
  let closed = false
  const clock = programClock(() => active.values(), tick)
  const key = (owner: Owner, id: string) => `${owner.scope}:${id}`
  const watchers = new Map<string, () => void>()
  function unwatch(owner: Owner, id: string) {
    const name = key(owner, id)
    watchers.get(name)?.()
    watchers.delete(name)
  }
  function disarm(entry: Active) {
    entry.next = undefined
    if (!entry.child) {
      forget(entry)
    }
  }
  function watch(owner: Owner, item: StoredProgram, files: Set<string>) {
    const { id, approvedDigest, revision } = item
    if (closed || !files.size || !approvedDigest) {
      return
    }
    unwatch(owner, id)
    const name = key(owner, id)
    const entry = active.get(name)
    if (entry && entry.digest !== approvedDigest) {
      disarm(entry)
    }
    const dispose = () => files.forEach((file) => unwatchFile(file, check))
    const check = () => {
      void enqueue(owner.scope, async () => {
        if (closed || watchers.get(name) !== dispose || !owner.current()) {
          return
        }
        const target = await programTarget(owner.cwd, item, true).catch(() => null)
        if (target?.digest === approvedDigest) {
          return
        }
        const { items, save } = await load(owner)
        const p = items.find((p) => p.id === id && p.revision === revision)
        if (!p || p.approvedDigest !== approvedDigest) {
          return
        }
        delete p.approvedDigest
        p.status = 'modified'
        const current = active.get(name)
        if (current) {
          disarm(current)
        }
        await save()
        unwatch(owner, id)
      }).catch(() => {})
    }
    files.forEach((file) => watchFile(file, { persistent: false }, check))
    watchers.set(name, dispose)
  }
  function forget(entry: Active) {
    active.delete(key(entry.owner, entry.item.id))
    clock.update()
  }
  async function halt(entry: Active) {
    entry.next = undefined
    const { child, item } = entry
    if (child) {
      requireThat(await child.stop(), 'termination_failed')
      await child.done
      item.last = child.snapshot(true)
      entry.child = undefined
    }
    item.status = 'stopped'
    forget(entry)
    changed(entry.owner.workspace)
  }
  async function record(entry: Active) {
    const { items, save } = await load(entry.owner)
    const p = items.find((p) => p.id === entry.item.id && p.revision === entry.item.revision)
    requireThat(p, 'stale')
    p.last = entry.item.last
    if (p.status !== 'modified') {
      p.status = entry.item.status
    }
    if (p.status === 'modified') {
      delete p.approvedDigest
      unwatch(entry.owner, p.id)
    }
    await save()
  }
  function run(entry: Active, cwd: string) {
    const { owner, item } = entry
    requireThat(!closed && owner.current(), 'denied')
    const child = launch(item, cwd, owner.workspace)
    entry.child = child
    changed(owner.workspace)
    const finish = (failed: boolean) =>
      enqueue(owner.scope, async () => {
        if (entry.child !== child) {
          return
        }
        entry.child = undefined
        item.last = child.snapshot(true)
        item.status = !failed && (closed || item.last.exitCode === 0) ? 'stopped' : 'error'
        if (failed || closed) {
          entry.next = undefined
        }
        if (!entry.next) {
          forget(entry)
        } else {
          clock.update()
        }
        try {
          await record(entry)
        } catch {
          forget(entry)
          changed(owner.workspace)
        }
      })
    void child.done.then(
      () => finish(false),
      () => finish(true)
    )
  }
  async function due(entry: Active, now: number) {
    const { owner, item } = entry
    if (active.get(key(owner, item.id)) !== entry || closed) {
      return
    }
    if (!owner.current()) {
      return halt(entry)
    }
    if (entry.child || !entry.next || entry.next > now) {
      return
    }
    const target = await programTarget(owner.cwd, item, true).catch(() => null)
    if (!target || target.digest !== entry.digest) {
      forget(entry)
      item.status = 'modified'
      await record(entry)
      return
    }
    entry.next = nextTime(item, now)
    run(entry, target.cwd)
  }
  function arm(
    owner: Owner,
    item: Program,
    digest: string,
    cwd: string,
    next?: number,
    runNow = false
  ) {
    requireThat(!closed && owner.current(), 'denied')
    const entry: Active = { owner, item, digest, next }
    if (!next || runNow) {
      run(entry, cwd)
    }
    active.set(key(owner, item.id), entry)
    clock.update()
    changed(owner.workspace)
  }
  async function restore(owner: Owner) {
    const { items, save } = await load(owner)
    let dirty = false
    for (const p of items) {
      if (!p.approvedDigest || active.has(key(owner, p.id))) {
        continue
      }
      requireThat(!closed && owner.current(), 'denied')
      const target = await programTarget(owner.cwd, p, true).catch(() => null)
      if (p.status === 'modified' || !target?.canAutoStart || target.digest !== p.approvedDigest) {
        delete p.approvedDigest
        p.status = 'modified'
        dirty = true
        continue
      }
      watch(owner, p, target.files)
      const previous = p.status
      try {
        p.status = 'stopped'
        arm(owner, p, target.digest, target.cwd, nextTime(p, Date.now()))
      } catch {
        p.status = 'error'
      }
      dirty ||= previous !== p.status
    }
    if (dirty) {
      await save()
    }
  }
  let ticking = false
  async function tick(now = Date.now()) {
    if (ticking || closed || draining()) {
      return
    }
    ticking = true
    try {
      await Promise.all(
        [...active.values()].map((entry) =>
          enqueue(entry.owner.scope, async () => {
            try {
              await due(entry, now)
            } catch {
              if (active.get(key(entry.owner, entry.item.id)) === entry) {
                await halt(entry)
              }
            }
          })
        )
      )
    } finally {
      ticking = false
    }
  }

  return {
    busy: () => ticking || Array.from(active.values()).some((entry) => !!entry.child),
    get: (owner: Owner, id: string) => active.get(key(owner, id)),
    watch,
    unwatch,
    halt,
    restore,
    arm,
    tick,
    async close(queues: Map<string, Promise<unknown>>) {
      closed = true
      watchers.forEach((dispose) => dispose())
      watchers.clear()
      clock.close()
      // Begin termination immediately, even if a storage request is still queued.
      for (const entry of active.values()) {
        void entry.child?.stop()
      }
      await Promise.allSettled(queues.values())
      await Promise.all(
        [...active.values()].map((entry) =>
          enqueue(entry.owner.scope, async () => {
            if (active.get(key(entry.owner, entry.item.id)) !== entry) {
              return
            }
            await halt(entry)
            if (entry.owner.current()) {
              await record(entry)
            }
          })
        )
      )
    }
  }
}
