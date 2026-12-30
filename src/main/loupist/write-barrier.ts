import { bounded, lifecycle, LifecycleError } from '../core-desktop/lifecycle-coordinator'
import { AsyncLocalStorage } from 'node:async_hooks'

const turn = new AsyncLocalStorage<{ active: boolean }>()
const settled = new Set<() => void>()
let active = 0
let drain: ReturnType<typeof Promise.withResolvers<void>> | undefined

export function draining() {
  return drain !== undefined || lifecycle.sealed
}

export function workInFlight() {
  return active > 0 || draining()
}

export async function admitWork<T>(work: () => Promise<T>) {
  if (draining() && !turn.getStore()?.active) {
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

export async function sealWrites() {
  if (drain) {
    throw new LifecycleError('busy')
  }
  const waiting = Promise.withResolvers<void>()
  drain = waiting
  const resume = () => {
    if (drain === waiting) {
      drain = undefined
    }
  }
  try {
    if (active) {
      await bounded(waiting.promise, 5000, 'saving')
    }
    return resume
  } catch (error) {
    resume()
    throw error
  }
}

export async function admitOperation<T>(start: () => Promise<T>): Promise<T> {
  if (draining()) {
    throw new LifecycleError('busy')
  }
  return start()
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
