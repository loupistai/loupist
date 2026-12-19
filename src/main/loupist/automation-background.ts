const listeners = new Set<() => void>()
export function onAutomationEdit(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function automationEdited() {
  for (const listener of listeners) {
    listener()
  }
}
