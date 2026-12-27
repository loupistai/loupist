import {
  browserGuestEditRevision,
  readBrowserGuestRelocationState,
  refreshBrowserGuestRelocationState
} from '../../guest-lifecycle/manager/registration/browser-guest-discard-protection'
import { attemptBrowserGuestUnload } from '../../guest-lifecycle/navigation/browser-guest-unload-policy'
import type { ClientPageUnloadProbe } from './browser-client-page-free-probe'

type GuardedMove = {
  id: string
  sourceId: number
  targetId: number
  guest: Electron.WebContents
  probing: Map<string, ClientPageUnloadProbe>
  signal: AbortSignal
  isCurrent: () => boolean
  commit: () => Promise<boolean>
}

async function checkMove(
  guest: Electron.WebContents,
  signal: AbortSignal,
  isCurrent: () => boolean
): Promise<'clean' | 'protected' | 'aborted'> {
  const state = readBrowserGuestRelocationState(guest)
  if (state === 'protected') {
    return state
  }
  if (!(await refreshBrowserGuestRelocationState(guest, signal)) || !isCurrent()) {
    return 'aborted'
  }
  const outcome = await attemptBrowserGuestUnload(guest, { probeOnly: true, signal })
  if (outcome === 'prevented' || outcome === 'timed-out') {
    return 'protected'
  }
  return outcome === 'allowed' ? 'clean' : 'aborted'
}

// Window release can quiesce several guests in parallel. Recheck each document at commit.
export async function prepareClientPageClose(
  guest: Electron.WebContents,
  signal: AbortSignal,
  current: () => boolean
): Promise<() => boolean> {
  if (!current() || (await checkMove(guest, signal, current)) !== 'clean') {
    return () => false
  }
  const revision = browserGuestEditRevision(guest)
  return () =>
    revision !== null &&
    !signal.aborted &&
    current() &&
    browserGuestEditRevision(guest) === revision &&
    readBrowserGuestRelocationState(guest) === 'clean'
}

export function guardClientPageRelocation(move: GuardedMove): Promise<boolean> {
  const { id, guest, sourceId, targetId, probing } = move
  const controller = new AbortController()
  const signal = AbortSignal.any([move.signal, controller.signal])
  const current = (): boolean => !signal.aborted && probing.get(id) === probe && move.isCurrent()
  const release = (): void => {
    if (probing.get(id) === probe) {
      probing.delete(id)
    }
  }
  // Publish the probe before entering Electron so an arriving command can cancel it.
  const outcome = Promise.resolve()
    .then(async () => {
      if (!current() || (await checkMove(guest, signal, current)) !== 'clean') {
        return false
      }
      if (!current() || readBrowserGuestRelocationState(guest) !== 'clean') {
        return false
      }
      release()
      return move.commit()
    })
    .catch(() => false)
    .finally(release)
  const probe: ClientPageUnloadProbe = {
    abort: () => controller.abort(),
    promise: outcome.then(() => {}),
    relocation: { sourceId, targetId, outcome }
  }
  probing.set(id, probe)
  return outcome
}
