import { AsyncLocalStorage } from 'node:async_hooks'

const turn = new AsyncLocalStorage<{ active: boolean }>()
type RestartCheck = (intent: 'automatic' | 'update') => boolean
const blockers = new Set<RestartCheck>()
const settled = new Set<() => void>()
let active = 0
let drain: ReturnType<typeof Promise.withResolvers<void>> | undefined

export function onRestartCheck(blocked: RestartCheck) {
  blockers.add(blocked)
  return () => blockers.delete(blocked)
}

export function restartBlocked(intent: 'automatic' | 'update' = 'automatic') {
  return Array.from(blockers).some((blocked) => blocked(intent))
}

export function draining() {
  return drain !== undefined
}

export function workInFlight() {
  return active > 0 || draining()
}

export async function admitWork<T>(work: () => Promise<T>) {
  if (drain && !turn.getStore()?.active) {
    throw new Error('Loupist is preparing to restart.')
  }
  return runWork(work)
}

async function runWork<T>(work: () => Promise<T>) {
  const scope = { active: true }
  active++
  try {
    return await turn.run(scope, work)
  } finally {
    scope.active = false
    if (!--active) {
      drain?.resolve()
      for (const wake of settled) {
        wake()
      }
    }
  }
}

export async function drainForRestart(park?: () => Promise<void>) {
  if (drain || restartBlocked('update')) {
    throw new Error('Loupist cannot restart while work is running.')
  }
  const waiting = Promise.withResolvers<void>()
  drain = waiting
  const resume = () => {
    if (drain === waiting) {
      drain = undefined
    }
  }
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => deadline.reject(new Error('Loupist is still saving work.')),
    10_000
  )
  try {
    if (active) {
      await Promise.race([waiting.promise, deadline.promise])
    }
    if (active || restartBlocked('update')) {
      throw new Error('Loupist still has unfinished work.')
    }
    // Only the retiring programs may persist their final PID records during the drain.
    if (park) {
      await Promise.race([runWork(park), deadline.promise])
    }
    return resume
  } catch (error) {
    resume()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// A running adapter can exit without a final RPC, so back off between checks until notified.
export function monitorIdle(
  enabled: () => boolean,
  check: () => void,
  intent: 'automatic' | 'update' = 'automatic'
) {
  let delay = 1000
  let timer: ReturnType<typeof setTimeout> | undefined
  function wake() {
    if (!enabled()) {
      clearTimeout(timer)
      timer = undefined
      delay = 1000
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = undefined
        if (enabled() && settled.has(wake)) {
          // A live stream may never fall idle. An approved restart drains accepted writes itself.
          if (intent === 'update' || !workInFlight()) {
            check()
          }
          if (settled.has(wake)) {
            delay = Math.min(delay * 2, intent === 'update' ? 5000 : 60000)
            wake()
          }
        }
      }, delay)
      timer.unref()
    }
  }
  settled.add(wake)
  wake()
  return () => {
    settled.delete(wake)
    clearTimeout(timer)
  }
}

export function waitForIdle(approved: () => boolean, settle: (valid: boolean) => void) {
  // Don't carry consent indefinitely if an approval or a run never settles.
  const expires = Date.now() + 5 * 60_000
  const stop = monitorIdle(
    () => true,
    () => {
      let valid = false
      try {
        const current = Date.now() < expires && approved()
        if (current && restartBlocked('update')) {
          return
        }
        valid = current
      } catch {
        // A detached renderer cannot authorize a later restart.
      }
      stop()
      settle(valid)
    },
    'update'
  )
  return stop
}
