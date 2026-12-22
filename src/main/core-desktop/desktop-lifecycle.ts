import '../loupist/lifetime'
import { bounded, lifecycle, type LifecycleIntent } from './lifecycle-coordinator'
import { traceLifecycle, flushLifecycleTrace } from '../updater/lifecycle/update-trace'

lifecycle.register({
  quiesce: async () => {
    if (process.platform === 'darwin') {
      const { retirePermissionHelpers } =
        await import('../computer/macos-permissions/macos-computer-use-permissions')
      await retirePermissionHelpers()
    }
  }
})

export async function quiesceDesktop(intent: LifecycleIntent) {
  traceLifecycle(intent)
  try {
    await lifecycle.quiesce(intent)
    traceLifecycle('retired')
  } catch (error) {
    traceLifecycle('teardown-failed')
    throw error
  } finally {
    if (intent === 'relaunch') {
      await bounded(flushLifecycleTrace(), 500, 'saving').catch(() =>
        console.warn('[Loupist] Lifecycle log write timed out.')
      )
    }
  }
}
