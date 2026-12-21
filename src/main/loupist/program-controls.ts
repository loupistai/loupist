import { randomUUID } from 'node:crypto'
import { onRestartCheck } from './updates/drain'
import type { Program, ProgramControl } from '../../shared/rpc-contract/program-params'
import { requireThat } from './contract'
import { managedServer } from './program-connection'
import { mayBeRunning } from './program-recovery'
import { launch, programTarget } from './program-process'
import { nextTime } from './program-schedule'
import { programKey, revoke, type EnqueueProgram, type LoadPrograms } from './program-approval'
import { programView, type StoredProgram } from './program-view'
import type { Owner, programRuntime } from './program-runtime'

export function needsProgramReview(request: ProgramControl) {
  return !['stop', 'disconnect', 'disable-auto-start', 'disable-background'].includes(
    request.program
  )
}

type Runtime = ReturnType<typeof programRuntime>
export type Approve = (program: Program, autoStart: boolean) => Promise<boolean>
export type ProgramPolicy = {
  login: (enabled: boolean) => Promise<void>
  reconcileLogin?: () => void
  available: () => boolean
  backgroundOnly: () => boolean
}

async function stopServer(owner: Owner, p: StoredProgram) {
  const id = p.remoteSession
  const target = await programTarget(owner.cwd, p, true)
  requireThat(id && target.digest === p.controllerDigest && owner.current(), 'stale')
  let stopped = false
  const child = launch(p, target.cwd, owner.workspace, {
    id,
    action: 'stop',
    report(state) {
      stopped = state.status === 'stopped'
    }
  })
  const deadline = setTimeout(() => void child.stop(), 10000)
  try {
    await child.done
    return stopped && child.snapshot(true).exitCode === 0
  } finally {
    clearTimeout(deadline)
  }
}

export function programControls(
  runtime: Runtime,
  load: LoadPrograms,
  enqueue: EnqueueProgram,
  approve: Approve | undefined,
  policy: ProgramPolicy | undefined,
  closed: () => boolean
) {
  const reviewing = new Set<string>()
  return async (owner: Owner, req: ProgramControl, confirm: () => void) => {
    const { program, id, revision } = req
    const key = programKey(owner, id)
    const lookup = async () => {
      requireThat(!closed() && owner.current(), 'denied')
      const { items, save, checkEdit } = await load(owner)
      await checkEdit(id)
      const p = items.find((item) => item.id === id)
      const entry = runtime.get(owner, id)
      requireThat(
        p && revision === p.revision && (!entry || entry.item.revision === revision),
        'stale'
      )
      confirm()
      return { p, entry, save }
    }
    const view = (p: StoredProgram) => [programView(p, runtime.get(owner, id))]
    if (program === 'confirm-stopped') {
      return enqueue(owner, async () => {
        const { p, entry, save } = await lookup()
        requireThat(!entry && p.processId === 0 && !reviewing.has(key), 'stale')
        delete p.processId
        p.pausedDigest = p.approvedDigest ?? p.pausedDigest
        delete p.approvedDigest
        p.revision = randomUUID()
        p.status = 'stopped'
        if (p.remoteSession) {
          p.recovery = 'unconfirmed'
        }
        await save()
        runtime.unwatch(owner, id)
        return view(p)
      })
    }
    const stopping = program === 'stop' || program === 'disconnect'
    if (stopping || program === 'disable-auto-start' || program === 'disable-background') {
      return enqueue(owner, async () => {
        const { p, entry, save } = await lookup()
        const detachOnly = program === 'disconnect'
        if (stopping) {
          requireThat(
            !detachOnly ||
              p.connection?.management === 'independent' ||
              (p.remoteSession && p.recovery === 'unconfirmed'),
            'denied'
          )
          if (!entry && !p.approvedDigest && !reviewing.has(key) && !p.remoteSession) {
            return view(p)
          }
          requireThat(entry?.child || !mayBeRunning(p.processId), 'unconfirmed')
          requireThat(
            p.recovery !== 'unconfirmed' ||
              (entry?.child && (detachOnly || entry.connectionState?.status === 'connected')),
            'unconfirmed'
          )
          p.pausedDigest = p.approvedDigest ?? p.pausedDigest
          delete p.approvedDigest
          p.status = p.status === 'modified' ? 'modified' : 'stopped'
          if (p.remoteSession) {
            p.recovery = 'unconfirmed'
            p.connectionState = { status: 'unknown' }
          } else {
            delete p.recovery
          }
        } else if (program === 'disable-auto-start') {
          revoke(p)
        } else {
          delete p.background
        }
        p.revision = randomUUID()
        await save()
        if (entry) {
          entry.item = p
        }
        if (program !== 'disable-background') {
          runtime.unwatch(owner, id)
        }
        if (!stopping) {
          if (entry?.recovery && !entry.child) {
            runtime.forget(entry)
          }
          return view(p)
        }
        if (entry) {
          await runtime.halt(entry)
          delete p.processId
        }
        if (p.remoteSession && !detachOnly) {
          const stopped = await stopServer(owner, p).catch(() => false)
          if (stopped) {
            delete p.remoteSession
            delete p.controllerDigest
            delete p.recovery
            p.connectionState = { status: 'stopped', received: Date.now() }
          }
        } else if (p.connection && !p.remoteSession) {
          p.connectionState = { status: 'disconnected' }
        }
        const fresh = await load(owner)
        const idx = fresh.items.findIndex((row) => row.id === id && row.revision === p.revision)
        requireThat(idx !== -1, 'stale')
        fresh.items[idx] = p
        await fresh.save()
        return view(p)
      })
    }
    const background = program === 'enable-background'
    const grant = program === 'enable-auto-start' || program === 'start-and-enable' || background
    requireThat(!reviewing.has(key), 'running')
    reviewing.add(key)
    const release = onRestartCheck(() => true)
    try {
      const review = await enqueue(owner, async () => {
        const { p, entry } = await lookup()
        requireThat(entry?.child || !mayBeRunning(p.processId), 'unconfirmed')
        requireThat(!grant || p.recovery !== 'unconfirmed', 'unconfirmed')
        requireThat(
          program !== 'enable-auto-start' || !managedServer(p) || p.remoteSession,
          'server_connected'
        )
        const target = await programTarget(owner.cwd, p, true)
        requireThat(!grant || target.canAutoStart, 'file_required')
        requireThat(!background || policy?.available(), 'background_unavailable')
        requireThat(!grant || !entry?.child || entry.digest === target.digest, 'stale')
        const savedDigest = p.approvedDigest ?? p.pausedDigest
        const codeChanged =
          p.status === 'modified' ||
          (savedDigest !== undefined && savedDigest !== target.digest) ||
          (entry?.digest !== undefined && entry.digest !== target.digest)
        const previouslyApproved = savedDigest === target.digest
        const needsReview =
          grant ||
          codeChanged ||
          (target.mutable && !previouslyApproved) ||
          (p.connection?.writes && !previouslyApproved && !p.remoteSession) ||
          (managedServer(p) && !previouslyApproved && !p.remoteSession)
        const viewProgram = programView(p, entry)
        return {
          digest: target.digest,
          needsReview,
          program: {
            ...viewProgram,
            status: codeChanged ? 'modified' : viewProgram.status,
            file: target.file,
            background: background || (!codeChanged && Boolean(p.background))
          }
        }
      })
      if (review.needsReview) {
        confirm()
        requireThat(approve && (await approve(review.program, grant)), 'approval_required')
      }
      return await enqueue(owner, async () => {
        const { p, entry, save } = await lookup()
        requireThat(entry?.child || !mayBeRunning(p.processId), 'unconfirmed')
        const target = await programTarget(owner.cwd, p, true)
        requireThat(target.digest === review.digest && (!grant || target.canAutoStart), 'stale')
        requireThat(!p.remoteSession || p.controllerDigest === target.digest, 'stale')
        requireThat(!entry?.child || program === 'restart' || grant, 'running')
        requireThat(!policy?.backgroundOnly(), 'denied')
        const checking = p.remoteSession && p.recovery === 'unconfirmed'
        requireThat(!checking || program === 'start', 'unconfirmed')
        const resume = program !== 'run' && !checking && p.pausedDigest === target.digest
        if (background || (resume && p.background)) {
          requireThat(policy && policy.available(), 'background_unavailable')
          await policy.login(true)
        }
        confirm()
        requireThat(!closed() && owner.current(), 'denied')
        p.file = target.file
        p.mutable = target.mutable
        p.canAutoStart = target.canAutoStart
        if ((p.approvedDigest ?? p.pausedDigest) !== target.digest) {
          revoke(p)
        }
        if (grant || resume) {
          p.approvedDigest = target.digest
          delete p.pausedDigest
          if (background) {
            p.background = true
          }
          if (p.status === 'modified') {
            p.status = 'stopped'
          }
        }
        if (entry && grant && entry.digest !== target.digest) {
          requireThat(!entry.child, 'stale')
          runtime.forget(entry)
          p.status = 'stopped'
        }
        const start = program !== 'enable-auto-start' && (!runtime.get(owner, id) || !grant)
        const startServer = managedServer(p) && !p.remoteSession && start
        if (startServer) {
          p.remoteSession = randomUUID()
          p.controllerDigest = target.digest
        }
        const armed = entry?.digest === target.digest ? entry.next : undefined
        if (start) {
          if (entry) {
            await runtime.halt(entry)
            delete p.processId
            p.last = entry.item.last
          }
          p.status = 'stopped'
          if (p.recovery !== 'unconfirmed') {
            delete p.recovery
          }
        }
        await save()
        if (p.approvedDigest) {
          runtime.watch(owner, p, target.files)
        } else {
          runtime.unwatch(owner, id)
        }
        if (start) {
          confirm()
          const next = program === 'run' ? armed : nextTime(p, Date.now())
          await runtime.arm(
            owner,
            p,
            target.digest,
            target.cwd,
            next,
            program === 'run',
            startServer
          )
        } else if (entry) {
          entry.item = p
        }
        return view(p)
      })
    } finally {
      release()
      reviewing.delete(key)
    }
  }
}
