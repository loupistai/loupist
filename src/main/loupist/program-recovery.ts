import type { Active } from './program-launch'
import { requireThat } from './contract'
import { inspect, revoke, type LoadPrograms } from './program-approval'
import type { StoredProgram } from './program-view'
import type { Owner } from './program-runtime'
import { nextTime } from './program-schedule'

// On POSIX the process group can survive a crash of the desktop owner.
export function mayBeRunning(pid?: number) {
  if (pid === undefined) {
    return false
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return true
  }
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}

export async function markLaunch(
  load: LoadPrograms,
  owner: Owner,
  item: StoredProgram,
  pid: number,
  runOnceDigest?: string
) {
  const { items, save } = await load(owner)
  const p = items.find((row) => row.id === item.id && row.revision === item.revision)
  requireThat(p && p.approvedDigest === item.approvedDigest, 'stale')
  requireThat(
    !p.pausedDigest ||
      p.pausedDigest === runOnceDigest ||
      (p.remoteSession && p.recovery === 'unconfirmed'),
    'stale'
  )
  if (pid === 0) {
    requireThat(!mayBeRunning(p.processId), 'unconfirmed')
  } else {
    requireThat(p.processId === 0, 'stale')
  }
  p.processId = pid
  await save()
  item.processId = pid
}

export function programRestore(
  load: LoadPrograms,
  callbacks: {
    active: (owner: Owner, id: string) => boolean
    closed: () => boolean
    retry: (owner: Owner, item: StoredProgram, digest: string) => void
    watch: (owner: Owner, item: StoredProgram, files: Set<string>) => void
    arm: (
      owner: Owner,
      item: StoredProgram,
      digest: string,
      cwd: string,
      next?: number
    ) => Promise<void>
  }
) {
  return async (
    owner: Owner,
    {
      backgroundOnly,
      foregroundOnly,
      onlyId
    }: {
      backgroundOnly?: boolean
      foregroundOnly?: boolean
      onlyId?: string
    }
  ) => {
    const { items } = await load(owner)
    for (const p of items) {
      if (
        (onlyId !== undefined && p.id !== onlyId) ||
        !p.approvedDigest ||
        p.pausedDigest ||
        p.recovery === 'unconfirmed' ||
        p.recovery === 'exhausted' ||
        callbacks.active(owner, p.id) ||
        (backgroundOnly && !p.background) ||
        (foregroundOnly && p.background) ||
        mayBeRunning(p.processId)
      ) {
        continue
      }
      requireThat(!callbacks.closed() && owner.current(), 'denied')
      const target = await inspect(owner, p)
      if (target === undefined) {
        callbacks.retry(owner, p, p.approvedDigest)
        continue
      }
      if (p.status === 'modified' || !target?.canAutoStart || target.digest !== p.approvedDigest) {
        const latest = await load(owner)
        const current = latest.items.find((row) => row.id === p.id && row.revision === p.revision)
        requireThat(current && current.approvedDigest === p.approvedDigest, 'stale')
        revoke(current)
        current.status = 'modified'
        await latest.save()
        continue
      }
      callbacks.watch(owner, p, target.files)
      try {
        p.status = 'stopped'
        await callbacks.arm(owner, p, target.digest, target.cwd, nextTime(p, Date.now()))
      } catch {
        const latest = await load(owner)
        const current = latest.items.find((row) => row.id === p.id && row.revision === p.revision)
        if (current) {
          current.status = 'error'
          await latest.save()
        }
      }
    }
  }
}

export async function recordExit(
  load: LoadPrograms,
  entry: Active,
  unwatch: (owner: Owner, id: string) => void
) {
  const { items, save } = await load(entry.owner)
  const p = items.find((p) => p.id === entry.item.id && p.revision === entry.item.revision)
  requireThat(p && p.processId === entry.item.processId, 'stale')
  if (!entry.terminationFailed) {
    delete p.processId
  }
  if (p.remoteSession && entry.connectionState?.status === 'stopped') {
    delete p.remoteSession
    delete p.controllerDigest
    delete p.recovery
    p.pausedDigest = p.approvedDigest ?? p.pausedDigest
    delete p.approvedDigest
  }
  p.last = entry.item.last
  if (p.status !== 'modified') {
    p.status = entry.item.status
  }
  if (p.status === 'modified') {
    revoke(p)
    unwatch(entry.owner, p.id)
  }
  if (p.recovery !== 'unconfirmed') {
    p.recovery = entry.recovery === 'exhausted' ? 'exhausted' : undefined
  }
  if (entry.connectionState) {
    p.connectionState = {
      ...entry.connectionState,
      status: entry.connectionState.status === 'stopped' ? 'stopped' : 'unknown'
    }
  }
  await save()
  entry.item.processId = p.processId
}
