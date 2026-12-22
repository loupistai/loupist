import { lifecycle } from '../core-desktop/lifecycle-coordinator'
import { workInFlight } from './write-barrier'

type Owner = {
  hasBackground(): boolean
  prepareUpdate?(): { stop(): Promise<void>; resume(): Promise<void> }
  start?(): Promise<void>
  enterForeground(): Promise<void>
  enterBackground(): Promise<void>
}

// One owner keeps the profile lock, local RPC socket and journals across window lifetimes.
export function createProgramMode() {
  let owner: Owner | undefined
  let automations: (() => boolean) | undefined
  let started = false
  let background = false
  let change = 0
  let pending = 0
  let transitions = Promise.resolve()

  function enqueue(work: (current: Owner) => Promise<void> | undefined) {
    pending++
    const current = owner
    const previous = transitions
    const next = (async () => {
      await previous
      return current && current === owner ? work(current) : undefined
    })()
    transitions = next
      .finally(() => {
        pending--
      })
      .catch(() => {
        console.warn('[Loupist] Could not change My code execution mode.')
      })
    return next
  }

  function start() {
    if (started) {
      return transitions
    }
    started = true
    return enqueue((current) => current.start?.())
  }

  function hasBackgroundAutomations() {
    return automations?.() === true
  }

  function hasBackground() {
    return owner?.hasBackground() === true || hasBackgroundAutomations()
  }

  return {
    start,
    settled: () => transitions,
    registerAutomations(scheduled: () => boolean, running: (backgroundOnly: boolean) => boolean) {
      if (automations) {
        throw new Error('Loupist already manages automations for this profile.')
      }
      const hasActive = () => scheduled() || running(true)
      automations = hasActive
      const release = lifecycle.register({
        inspect: () => (hasActive() ? [{ severity: 'auto-only', code: 'schedule' }] : [])
      })
      return () => {
        if (automations === hasActive) {
          release()
          automations = undefined
        }
      }
    },
    register(next: Owner) {
      if (owner) {
        throw new Error('Loupist already manages programs for this profile.')
      }
      owner = next
      const release = lifecycle.register({
        inspect: () =>
          next.hasBackground() ? [{ severity: 'auto-only', code: 'background' }] : [],
        prepare: () => next.prepareUpdate?.()
      })
      if (started) {
        void enqueue((current) => current.start?.())
      }
      return () => {
        if (owner === next) {
          release()
          owner = undefined
        }
      }
    },
    isBackground: () => background,
    hasBackground,
    hasBackgroundAutomations,
    canRetire: () => started && background && !pending && !workInFlight() && !hasBackground(),
    setBackground(value: boolean) {
      if (value === background) {
        return transitions
      }
      background = value
      const revision = ++change
      if (started) {
        return enqueue((current) => {
          if (!value && revision !== change) {
            return undefined
          }
          return value ? current.enterBackground() : current.enterForeground()
        })
      }
      return transitions
    }
  }
}

export const programMode = createProgramMode()
export const isProgramBackground = programMode.isBackground
