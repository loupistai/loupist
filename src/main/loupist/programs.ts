import { admitWork } from './updates/drain'
import { programView, readPrograms, type StoredProgram } from './program-view'
import { randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { nextTime } from './program-schedule'
import type {
  Program,
  ProgramControl,
  ProgramRequest
} from '../../shared/rpc-contract/program-params'
import { requireThat } from './contract'
import type { StorageClient } from './storage/client'
import { programTarget } from './program-process'
import { programRuntime, type Owner } from './program-runtime'

function checkCommand(command: string) {
  const executable = win32.basename(command.trim())
  requireThat(
    !/^(?:launchctl|crontab|schtasks|systemctl)(?:\.exe)?$/i.test(executable),
    'Loupist cannot register a host scheduler. Use a scheduled program in Automations.'
  )
}

export function localPrograms(
  storage: StorageClient,
  changed: (workspace: string) => void,
  approve?: (program: Program, autoStart: boolean) => Promise<boolean>
) {
  const queues = new Map<string, Promise<unknown>>()
  let closed = false
  const runtime = programRuntime(load, enqueue, changed)
  function enqueue<T>(scope: string, work: () => Promise<T>) {
    const task = (queues.get(scope) ?? Promise.resolve()).then(work, work)
    queues.set(scope, task)
    const release = () => {
      if (queues.get(scope) === task) {
        queues.delete(scope)
      }
    }
    void task.then(release, release)
    return task
  }
  async function load(owner: Owner) {
    const row = { family: 'programs' as const, scope: owner.scope }
    const { version, body } = await storage.read(row, owner.current)
    const items = readPrograms(body)
    const save = async () => {
      await storage.write(
        row,
        version,
        Buffer.from(JSON.stringify({ schemaVersion: 1, workspace: owner.workspace, items })),
        owner.current
      )
      changed(owner.workspace)
    }
    return { items, save }
  }
  async function dispatch(
    owner: Owner,
    req: ProgramRequest | ProgramControl,
    confirm?: () => void
  ): Promise<Program[]> {
    requireThat(!closed && owner.current(), 'denied')
    const { items, save } = await load(owner)
    const view = (p: StoredProgram, log = false) => programView(p, runtime.get(owner, p.id), log)
    if (req.program === 'list') {
      return items.map((p) => view(p))
    }
    if (req.program === 'register') {
      checkCommand(req.definition.command)
      requireThat(items.length < 64, 'program_limit')
      const p: Program = {
        ...req.definition,
        id: randomUUID(),
        revision: randomUUID(),
        status: 'stopped'
      }
      if (p.kind === 'daemon') {
        delete p.schedule
      }
      nextTime(p, Date.now())
      const target = await programTarget(owner.cwd, p, false)
      p.file = target.file
      p.mutable = target.mutable
      p.canAutoStart = target.canAutoStart
      items.push(p)
      await save()
      return [view(p)]
    }
    const p = items.find((item) => item.id === req.id)
    requireThat(p, 'unknown_program')
    const entry = runtime.get(owner, p.id)
    if (req.program === 'edit' || req.program === 'remove' || req.program === 'stop') {
      const expected = 'revision' in req ? req.revision : req.expectedRevision
      requireThat(expected === p.revision && (!entry || entry.item.revision === expected), 'stale')
    }
    switch (req.program) {
      case 'show':
      case 'logs':
        return [view(p, req.program === 'logs')]
      case 'stop':
        if (entry) {
          await runtime.halt(entry)
          p.last = entry.item.last
          if (p.status !== 'modified') {
            p.status = 'stopped'
          }
          await save()
        }
        return [view(p)]
      case 'remove':
        if (entry) {
          await runtime.halt(entry)
        }
        items.splice(items.indexOf(p), 1)
        await save()
        runtime.unwatch(owner, p.id)
        return []
      case 'edit': {
        checkCommand(req.changes.command ?? p.command)
        Object.assign(p, req.changes, { revision: randomUUID(), status: 'stopped' })
        if (p.kind === 'daemon') {
          delete p.schedule
        }
        nextTime(p, Date.now())
        const target = await programTarget(owner.cwd, p, false)
        p.file = target.file
        p.mutable = target.mutable
        p.canAutoStart = target.canAutoStart
        delete p.approvedDigest
        if (entry) {
          await runtime.halt(entry)
        }
        delete p.last
        await save()
        runtime.unwatch(owner, p.id)
        return [view(p)]
      }
      case 'disable-auto-start':
        requireThat(confirm && p.revision === req.revision, 'stale')
        confirm()
        delete p.approvedDigest
        await save()
        runtime.unwatch(owner, p.id)
        return [view(p)]
      case 'enable-auto-start':
      case 'restart':
      case 'run':
      case 'start': {
        requireThat(confirm && p.revision === req.revision, 'stale')
        const autoStart = req.program === 'enable-auto-start'
        requireThat(autoStart || !entry?.child || req.program === 'restart', 'running')
        const target = await programTarget(owner.cwd, p, true)
        confirm()
        requireThat(!closed && owner.current(), 'denied')
        requireThat(!autoStart || target.canAutoStart, 'file_required')
        if (autoStart || target.mutable) {
          requireThat(
            approve && (await approve({ ...view(p), file: target.file }, autoStart)),
            'approval_required'
          )
          requireThat((await programTarget(owner.cwd, p, true)).digest === target.digest, 'stale')
          confirm()
        }
        requireThat(!closed && owner.current(), 'denied')
        p.file = target.file
        p.mutable = target.mutable
        p.canAutoStart = target.canAutoStart
        if (autoStart) {
          p.approvedDigest = target.digest
          if (p.status === 'modified') {
            p.status = 'stopped'
          }
          await save()
          runtime.watch(owner, p, target.files)
          return [view(p)]
        }
        if (p.approvedDigest !== target.digest) {
          delete p.approvedDigest
        }
        const armed = entry?.digest === target.digest ? entry.next : undefined
        if (entry) {
          await runtime.halt(entry)
        }
        const next = req.program === 'run' ? armed : nextTime(p, Date.now())
        p.status = 'stopped'
        await save()
        confirm()
        if (!p.approvedDigest) {
          runtime.unwatch(owner, p.id)
        }
        runtime.arm(owner, p, target.digest, target.cwd, next, req.program === 'run')
        return [view(p)]
      }
    }
  }
  return {
    busy: () => queues.size > 0 || runtime.busy(),
    restore: (owner: Owner) => admitWork(() => enqueue(owner.scope, () => runtime.restore(owner))),
    request: (owner: Owner, req: ProgramRequest) =>
      admitWork(() => enqueue(owner.scope, () => dispatch(owner, req))),
    control: (owner: Owner, req: ProgramControl, confirm: () => void) =>
      admitWork(() => enqueue(owner.scope, () => dispatch(owner, req, confirm))),
    tick: runtime.tick,
    async close() {
      closed = true
      await runtime.close(queues)
    }
  }
}
