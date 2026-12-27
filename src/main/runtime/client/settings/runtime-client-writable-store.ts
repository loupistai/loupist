import type { SettingsStore } from './runtime-client-settings-hook-reconcile'

export function requireWritableStore(store: SettingsStore | null) {
  const read = store?.getSettings
  const write = store?.updateSettings
  if (!store || !read || !write) {
    throw new Error('runtime_unavailable')
  }
  return {
    read: () => read.call(store),
    write: (patch: Parameters<typeof write>[0]) =>
      write.call(store, patch, { notifyListeners: true })
  }
}
