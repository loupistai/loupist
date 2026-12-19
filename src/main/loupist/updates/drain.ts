import { AsyncLocalStorage } from 'node:async_hooks'

const turn = new AsyncLocalStorage<{ active: boolean }>()
const blockers = new Set<() => boolean>()
const settled = new Set<() => void>()
let active = 0
let drain: ReturnType<typeof Promise.withResolvers<void>> | undefined

export function onRestartCheck(blocked: () => boolean) {
  blockers.add(blocked)
  return () => blockers.delete(blocked)
}

export function restartBlocked() {
  return Array.from(blockers).some((blocked) => blocked())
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

export async function drainForRestart() {
  if (drain || restartBlocked()) {
    throw new Error('Loupist cannot restart while work is running.')
  }
  const waiting = Promise.withResolvers<void>()
  drain = waiting
  const resume = () => {
    if (drain === waiting) {
      drain = undefined
    }
  }
  const timer = setTimeout(() => waiting.reject(new Error('Loupist is still saving work.')), 10_000)
  try {
    if (active) {
      await waiting.promise
    }
    if (active || restartBlocked()) {
      throw new Error('Loupist still has unfinished work.')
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
export function monitorIdle(enabled: () => boolean, check: () => void) {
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
          if (!workInFlight()) {
            check()
          }
          if (settled.has(wake)) {
            delay = Math.min(delay * 2, 60000)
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
  const stop = monitorIdle(
    () => true,
    () => {
      let valid = false
      try {
        const current = approved()
        if (current && restartBlocked()) {
          return
        }
        valid = current
      } catch {
        // A detached renderer or expired owner cannot authorize a later restart.
      }
      stop()
      settle(valid)
    }
  )
  return stop
}
