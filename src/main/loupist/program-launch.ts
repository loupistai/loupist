import type { Program } from '../../shared/rpc-contract/program-params'
import type { StoredProgram } from './program-view'
import type { Owner } from './program-runtime'
import { requireThat } from './contract'
import { markLaunch } from './program-recovery'
import { launch, programTarget } from './program-process'
import type { LoadPrograms } from './program-approval'
import { managedServer, type ProgramSession } from './program-connection'
import { programEvents } from './program-events'

export type Active = {
  owner: Owner
  item: StoredProgram
  digest: string
  next?: number
  child?: ReturnType<typeof launch>
  recovery?: Program['recovery']
  connectionState?: Program['connectionState']
  failures: number
  fileChecks: number
  stopping?: boolean
  terminationFailed?: boolean
}

export async function launchVerified(
  entry: Active,
  cwd: string,
  startServer: boolean,
  load: LoadPrograms,
  changed: (workspace: string) => void,
  current: () => boolean
) {
  const { owner, item } = entry
  let lastNotification = 0
  const session: ProgramSession | undefined = item.connection
    ? {
        id: item.remoteSession ?? item.id,
        action: managedServer(item) ? (startServer ? 'start' : 'attach') : 'connect',
        report(state) {
          if (entry.child !== child || entry.stopping) {
            return
          }
          const prior = entry.connectionState
          entry.connectionState = {
            ...state,
            observed: state.observed ?? prior?.observed,
            applied: state.applied ?? prior?.applied
          }
          if (state.status === 'stopped' && item.remoteSession) {
            void child.stop()
          }
          if (state.status !== prior?.status || Date.now() - lastNotification >= 5000) {
            lastNotification = Date.now()
            changed(owner.workspace)
          }
        }
      }
    : undefined
  entry.recovery = undefined
  if (session) {
    entry.connectionState = { ...item.connectionState, status: 'connecting' }
  }

  await markLaunch(load, owner, item, 0)
  const events = programEvents(
    owner.workspace,
    item.id,
    entry.digest,
    () =>
      current() &&
      !entry.stopping &&
      entry.item.status !== 'modified' &&
      entry.recovery !== 'unconfirmed' &&
      item.recovery !== 'unconfirmed'
  )
  let pending: unknown[] | undefined = []
  const spawn = async () => {
    const final = await programTarget(owner.cwd, item, true)
    requireThat(current() && final.cwd === cwd && entry.digest === final.digest, 'stale')
    if (session && item.connection?.writes && item.recovery !== 'unconfirmed') {
      requireThat(owner.writes, 'denied')
      session.data = owner.writes(
        item.connection.writes,
        () => current() && !entry.stopping && entry.item.status !== 'modified' && !!entry.child
      )
    }
    return launch(item, cwd, owner.workspace, session, (packet) => {
      if (item.remoteSession) {
        return
      }
      if (pending) {
        if (packet && pending.length < 32) {
          pending.push(packet)
        }
      } else {
        events(packet)
      }
    })
  }
  const child = await spawn().catch(async (error) => {
    await session?.data?.close()
    const latest = await load(owner)
    const row = latest.items.find((row) => row.id === item.id && row.revision === item.revision)
    if (row?.processId === 0) {
      delete row.processId
      await latest.save()
    }
    throw error
  })
  entry.child = child
  void child.done.catch(() => {})
  try {
    if (child.pid) {
      await markLaunch(load, owner, item, child.pid)
    }
    requireThat(current(), 'denied')
    for (const packet of pending) {
      events(packet)
    }
    pending = undefined
  } catch (error) {
    entry.recovery = 'unconfirmed'
    await child.stop()
    await child.done
    entry.child = undefined
    throw error
  }
  changed(owner.workspace)
  return child
}
