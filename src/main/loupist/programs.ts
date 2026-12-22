import { randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { admitOperation } from './write-barrier'
import type {
  Program,
  ProgramControl,
  ProgramRequest
} from '../../shared/rpc-contract/program-params'
import { requireThat } from './contract'
import type { StorageClient } from './storage/client'
import { programTarget } from './program-process'
import { programRuntime, type Owner } from './program-runtime'
import { mayBeRunning } from './program-recovery'
import { managedServer } from './program-connection'
import { programControls, type Approve, type ProgramPolicy } from './program-controls'
import { programLibrary } from './program-library'
import { programView, type StoredProgram } from './program-view'
import { revoke } from './program-approval'
import { scriptInvocation } from './program-inputs'
import { nextTime } from './program-schedule'

function checkCommand(p: Program) {
  const executable = win32.basename(p.command.trim())
  requireThat(
    !/^(?:launchctl|crontab|schtasks|systemctl)(?:\.exe)?$/i.test(executable),
    'Loupist cannot register a host scheduler. Use a scheduled program in Automations.'
  )
  requireThat(!managedServer(p) || p.kind === 'daemon', 'invalid_schedule')
  if (p.kind === 'daemon') {
    delete p.schedule
  }
  nextTime(p, Date.now())
}

async function resolveFile(owner: Owner, p: Program) {
  const target = await programTarget(owner.cwd, p, false)
  p.file = target.file
  p.mutable = target.mutable
  p.canAutoStart = target.canAutoStart
}

export function localPrograms(
  storage: StorageClient,
  changed: (workspace: string) => void,
  approve?: Approve,
  policy?: ProgramPolicy
) {
  const queues = new Map<string, Promise<unknown>>()
  const operations = new AbortController()
  const runtime = programRuntime(load, enqueue, changed)
  const control = programControls(
    runtime,
    load,
    enqueue,
    approve,
    policy,
    () => operations.signal.aborted
  )
  function enqueue<T>(owner: Owner, work: () => Promise<T>) {
    const scope = owner.data?.programs ?? owner.scope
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
  async function load(owner: Owner, bookkeeping = false) {
    const row = { family: 'programs' as const, scope: owner.data?.programs ?? owner.scope }
    const signal = bookkeeping
      ? owner.signal
      : owner.signal
        ? AbortSignal.any([owner.signal, operations.signal])
        : operations.signal
    const { version, body } = await storage.read(row, owner.current, signal)
    const { items, checkEdit, encode, priorLogin } = programLibrary(body, owner, bookkeeping)
    const save = async () => {
      const saved = encode()
      await storage.write(row, version, Buffer.from(JSON.stringify(saved)), owner.current, {
        signal
      })
      changed(owner.workspace)
      if (priorLogin && !saved.items.some((p) => p.background && p.approvedDigest)) {
        policy?.reconcileLogin?.()
      }
    }
    return { items, save, checkEdit }
  }
  async function dispatch(owner: Owner, req: ProgramRequest, linked: boolean): Promise<Program[]> {
    requireThat(!operations.signal.aborted && owner.current(), 'denied')
    const { items, save, checkEdit } = await load(owner)
    const view = async (p: StoredProgram, log = false) => {
      const output = programView(p, runtime.get(owner, p.id), log)
      if (!p.canAutoStart && scriptInvocation(p)?.script) {
        await resolveFile(owner, output).catch(() => {
          output.canAutoStart = false
        })
      }
      if (policy?.available()) {
        output.backgroundAvailable = true
      }
      return output
    }
    if (req.program === 'list') {
      return Promise.all(items.map((p) => view(p)))
    }
    if (req.program === 'register') {
      requireThat(items.length < 256, 'program_limit')
      const p: Program = {
        ...req.definition,
        id: randomUUID(),
        revision: randomUUID(),
        status: 'stopped'
      }
      checkCommand(p)
      await resolveFile(owner, p)
      items.push(p)
      await save()
      return [await view(p)]
    }
    const p = items.find((item) => item.id === req.id)
    requireThat(p, 'unknown_program')
    if (!('expectedRevision' in req)) {
      return [await view(p, req.program === 'logs')]
    }
    await checkEdit(p.id)
    const entry = runtime.get(owner, p.id)
    requireThat(
      req.expectedRevision === p.revision && (!entry || entry.item.revision === p.revision),
      'stale'
    )
    if (req.program === 'edit') {
      const previous: Record<string, unknown> = p
      const changes: Record<string, unknown> = { ...req.changes }
      for (const key of Object.keys(changes)) {
        if (isDeepStrictEqual(changes[key], previous[key])) {
          delete changes[key]
        }
      }
      const fields = Object.keys(changes)
      if (!fields.length) {
        return [await view(p)]
      }
      const tradingLabel = [p.mode, changes.mode].some(
        (mode) => mode === 'live' || mode === 'paper'
      )
      if (
        fields.every(
          (key) => key === 'name' || key === 'targets' || (key === 'mode' && !tradingLabel)
        )
      ) {
        const revision = randomUUID()
        Object.assign(p, changes, { revision })
        await save()
        if (entry) {
          Object.assign(entry.item, changes, { revision })
        }
        return [await view(p)]
      }
    }
    if (linked && req.program === 'remove') {
      requireThat(
        !entry && p.status === 'stopped' && !p.approvedDigest && !p.pausedDigest && !p.recovery,
        'denied'
      )
    }
    requireThat(!p.remoteSession, 'server_connected')
    requireThat(entry?.child || !mayBeRunning(p.processId), 'unconfirmed')
    if (req.program === 'edit') {
      Object.assign(p, req.changes, { revision: randomUUID(), status: 'stopped' })
      checkCommand(p)
      await resolveFile(owner, p)
      revoke(p)
      delete p.processId
      delete p.last
      delete p.connectionState
      delete p.recovery
    } else {
      items.splice(items.indexOf(p), 1)
    }
    if (entry) {
      await runtime.halt(entry)
    }
    await save()
    runtime.unwatch(owner, p.id)
    return req.program === 'edit' ? [await view(p)] : []
  }

  return {
    impacts: runtime.impacts,
    prepareUpdate() {
      const daemons = runtime.daemons()
      return {
        stop: () => runtime.stopAll(daemons),
        async resume() {
          // Restore only previously running daemons, with normal approval and file checks.
          await Promise.all(
            daemons.map(({ owner, item }) =>
              enqueue(owner, async () => {
                if (!operations.signal.aborted && owner.current()) {
                  await runtime.restore(owner, {
                    onlyId: item.id,
                    backgroundOnly: policy?.backgroundOnly()
                  })
                  requireThat(runtime.get(owner, item.id)?.child, 'restore_failed')
                }
              })
            )
          )
        }
      }
    },
    hasBackground: runtime.hasBackground,
    async enterBackground() {
      await Promise.allSettled(queues.values())
      await runtime.enterBackground()
    },
    restore: (owner: Owner, foregroundOnly = false) =>
      admitOperation(() =>
        enqueue(owner, () =>
          runtime.restore(owner, { backgroundOnly: policy?.backgroundOnly(), foregroundOnly })
        )
      ),
    request: (owner: Owner, req: ProgramRequest, linked = false) =>
      admitOperation(() => enqueue(owner, () => dispatch(owner, req, linked))),
    control: (owner: Owner, req: ProgramControl, confirm: () => void, review?: Approve) =>
      admitOperation(() => control(owner, req, confirm, review)).finally(() => {
        if (req.program === 'enable-background') {
          policy?.reconcileLogin?.()
        }
      }),
    tick: runtime.tick,
    async close() {
      operations.abort()
      await runtime.close(queues)
    }
  }
}
