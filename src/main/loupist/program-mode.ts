import { admitWork, onRestartCheck, workInFlight } from './updates/drain'

export const PROGRAM_LOGIN_FLAG = '--loupist-program-login'

type Owner = {
  hasBackground(): boolean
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
  let transitions = Promise.resolve()

  function enqueue(work: (current: Owner) => Promise<void> | undefined) {
    const current = owner
    const previous = transitions
    const next = admitWork(async () => {
      await previous
      return current && current === owner ? work(current) : undefined
    })
    transitions = next.catch(() => {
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
    registerAutomations(hasActive: () => boolean) {
      if (automations) {
        throw new Error('Loupist already manages automations for this profile.')
      }
      automations = hasActive
      const release = onRestartCheck(hasActive)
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
      const release = onRestartCheck(() => next.hasBackground())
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
    canRetire: () => started && background && !workInFlight() && !hasBackground(),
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
