type Closable = { close(): void }

export async function closeStorage(resources: {
  knowledge?: Closable
  signals?: Closable
  assets?: Closable
  closeLens?: () => void
  closeProfile: () => Promise<void>
}) {
  const failures: unknown[] = []
  const steps: (() => void | Promise<void>)[] = [
    () => resources.knowledge?.close(),
    () => resources.signals?.close(),
    () => resources.assets?.close(),
    () => resources.closeLens?.(),
    resources.closeProfile
  ]
  for (const close of steps) {
    try {
      await close()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, 'Failed to close Loupist storage')
  }
}
