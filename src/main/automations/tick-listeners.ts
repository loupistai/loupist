export const DEFAULT_TICK_MS = 60_000

export function startAutomationTicks(run: () => void, ms = DEFAULT_TICK_MS) {
  return setInterval(run, ms)
}

export function tickListeners() {
  const listeners = new Set<() => void>()
  const failed = (error: unknown) => console.warn('[automations] tick listener failed', error)
  return {
    add(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify(legacy: (() => void) | null) {
      for (const listener of [legacy, ...listeners]) {
        try {
          void Promise.resolve(listener?.()).catch(failed)
        } catch (error) {
          failed(error)
        }
      }
    }
  }
}
