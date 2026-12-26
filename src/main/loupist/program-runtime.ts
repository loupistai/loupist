import { programImpacts } from './program-impacts'
import { programRestore, recordExit } from './program-recovery'
import { draining } from './write-barrier'
import { requireThat } from './contract'
import { nextTime, programClock } from './program-schedule'
import {
  inspect,
  programKey,
  programWatchers,
  revoke,
  type LoadPrograms,
  type EnqueueProgram
} from './program-approval'
import { launchVerified, type Active } from './program-launch'
import type { StoredProgram, ProgramBinding } from './program-view'
import type { Access } from './workspace-access'
import type { programWriters } from './program-data'

export type Owner = Pick<Access, 'scope' | 'workspace' | 'cwd' | 'current'> & {
  signal?: AbortSignal
  sibling?: (binding: ProgramBinding) => Promise<boolean>
  data?: Pick<Access['data'], 'programs'>
  writes?: ReturnType<ReturnType<typeof programWriters>>
}
export function programRuntime(
  load: LoadPrograms,
  enqueue: EnqueueProgram,
  changed: (workspace: string) => void
) {
  const active = new Map<string, Active>()
  let closed = false
  const lifetime = new AbortController()
  // Finish PID bookkeeping against this profile's storage after workspace access has ended.
  const processRecords: LoadPrograms = (owner) =>
    load({ ...owner, signal: lifetime.signal, current: () => !lifetime.signal.aborted }, true)
  const clock = programClock(() => active.values(), tick)
  const get = (owner: Owner, id: string) => active.get(programKey(owner, id))
  const watchers = programWatchers(load, enqueue, (key) => {
    const entry = active.get(key)
    if (entry) {
      revoke(entry.item)
      entry.item.status = 'modified'
      entry.next = undefined
      if (!entry.child) {
        forget(entry)
      }
    }
  })
  function forget(entry: Active) {
    const key = programKey(entry.owner, entry.item.id)
    if (active.get(key) === entry) {
      active.delete(key)
      clock.update()
    }
  }
  async function halt(entry: Active) {
    entry.next = undefined
    entry.stopping = true
    const { child, item } = entry
    if (child) {
      entry.recovery = 'unconfirmed'
      requireThat(await child.stop(), 'termination_failed')
      await child.done
      item.last = child.snapshot(true)
      entry.child = undefined
    }
    item.status = 'stopped'
    forget(entry)
    changed(entry.owner.workspace)
  }
  const record = (entry: Active) =>
    recordExit(entry.item.processId === undefined ? load : processRecords, entry, watchers.unwatch)
  async function haltAndRecord(entry: Active) {
    const { child } = entry
    await halt(entry)
    if (child) {
      await record(entry)
    }
  }
  function retry(entry: Active, reason: 'retrying' | 'unavailable', now: number) {
    const attempt = reason === 'retrying' ? entry.failures++ : entry.fileChecks++
    entry.recovery = reason
    entry.next = now + Math.min(60000, 1000 * 2 ** Math.min(6, attempt))
    clock.update()
    changed(entry.owner.workspace)
  }
  async function run(entry: Active, cwd: string, startServer = false, runOnce = false) {
    const { owner } = entry
    requireThat(!closed && !draining() && owner.current(), 'denied')
    const child = await launchVerified(
      entry,
      cwd,
      startServer,
      processRecords,
      changed,
      () => !closed && owner.current(),
      runOnce ? entry.digest : undefined
    )
    const finish = (failed: boolean) =>
      enqueue(owner, async () => {
        if (entry.child !== child) {
          return
        }
        const item = entry.item
        entry.terminationFailed = failed
        entry.child = undefined
        item.last = child.snapshot(true)
        item.status = !failed && (closed || item.last.exitCode === 0) ? 'stopped' : 'error'
        if (failed || closed || entry.stopping || entry.connectionState?.status === 'stopped') {
          entry.next = undefined
        } else if (
          item.kind === 'daemon' &&
          item.background &&
          item.approvedDigest === entry.digest &&
          (item.status === 'error' || item.connection)
        ) {
          if (Date.now() - item.last.started >= 60000) {
            entry.failures = 0
          }
          if (entry.failures < 5) {
            retry(entry, 'retrying', Date.now())
          } else {
            entry.recovery = 'exhausted'
          }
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
    if (get(owner, item.id) !== entry || closed || draining()) {
      return
    }
    if (!owner.current()) {
      return haltAndRecord(entry)
    }
    if (entry.child || !entry.next || entry.next > now) {
      return
    }
    const target = await inspect(owner, item)
    if (target === undefined) {
      retry(entry, 'unavailable', now)
      return
    }
    if (!target || target.digest !== entry.digest) {
      forget(entry)
      item.status = 'modified'
      await record(entry)
      return
    }
    entry.fileChecks = 0
    if (entry.recovery) {
      const { items } = await load(owner)
      const current = items.find((row) => row.id === item.id)
      if (
        !current ||
        current.revision !== item.revision ||
        current.pausedDigest ||
        (item.approvedDigest && current.approvedDigest !== entry.digest)
      ) {
        forget(entry)
        return
      }
      if (item.approvedDigest) {
        watchers.watch(owner, item, target.files)
      }
      if (item.kind === 'scheduled') {
        entry.next = nextTime(item, now)
        entry.recovery = undefined
        changed(owner.workspace)
        return
      }
    }
    entry.next = nextTime(item, now)
    await run(entry, target.cwd)
  }
  async function arm(
    owner: Owner,
    item: StoredProgram,
    digest: string,
    cwd: string,
    next?: number,
    runNow = false,
    startServer = false
  ) {
    requireThat(!closed && owner.current() && !get(owner, item.id), 'denied')
    const entry: Active = { owner, item, digest, next, failures: 0, fileChecks: 0 }
    active.set(programKey(owner, item.id), entry)
    try {
      if (!next || runNow) {
        await run(entry, cwd, startServer, runNow)
      }
    } catch (error) {
      if (!entry.child) {
        forget(entry)
      }
      throw error
    }
    clock.update()
    changed(owner.workspace)
  }
  const restore = programRestore(load, {
    active: (owner, id) => !!get(owner, id),
    closed: () => closed,
    arm,
    watch: watchers.watch,
    retry(owner, item, digest) {
      const pending = { owner, item, digest, failures: 0, fileChecks: 0 }
      active.set(programKey(owner, item.id), pending)
      retry(pending, 'unavailable', Date.now())
    }
  })
  async function tick(now = Date.now()) {
    if (closed || draining()) {
      return
    }
    watchers.prune()
    const ready = [...active.values()].filter(
      (entry) => (!entry.child && entry.next && entry.next <= now) || !entry.owner.current()
    )
    await Promise.all(
      ready.map((entry) =>
        enqueue(entry.owner, async () => {
          try {
            await due(entry, now)
          } catch {
            if (get(entry.owner, entry.item.id) === entry) {
              await haltAndRecord(entry)
            }
          }
        })
      )
    )
  }
  async function stopAll(entries: Active[], foregroundOnly = false) {
    const targets = foregroundOnly ? entries.filter((entry) => !entry.item.background) : entries
    for (const entry of targets) {
      entry.stopping = true
      void entry.child?.stop()
    }
    const stopped = await Promise.allSettled(
      targets.map((entry) =>
        enqueue(entry.owner, async () => {
          const { owner, item } = entry
          if (get(owner, item.id) !== entry || (foregroundOnly && item.background)) {
            return
          }
          await haltAndRecord(entry)
        })
      )
    )
    const failure = stopped.find((result) => result.status === 'rejected')
    if (failure) {
      throw failure.reason
    }
  }
  return {
    ...programImpacts(active),
    stopAll,
    hasBackground: () => [...active.values()].some((e) => e.item.background && e.owner.current()),
    enterBackground: () => stopAll([...active.values()], true),
    get,
    watch: watchers.watch,
    unwatch: watchers.unwatch,
    halt,
    restore,
    arm,
    tick,
    wake: () => (active.size || watchers.watching()) && clock.wake(),
    forget,
    async close(queues: Map<string, Promise<unknown>>) {
      closed = true
      watchers.close()
      clock.close()
      for (const entry of active.values()) {
        void entry.child?.retire()
      }
      try {
        await Promise.allSettled(queues.values())
        await stopAll([...active.values()])
      } finally {
        // A child can finish and enqueue its exit while the initial queues are draining.
        await Promise.allSettled(queues.values())
        lifetime.abort()
      }
    }
  }
}
