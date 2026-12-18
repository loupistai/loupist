import { AsyncLocalStorage } from 'node:async_hooks'

const turn = new AsyncLocalStorage<{ active: boolean }>()
const blockers = new Set<() => boolean>()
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
