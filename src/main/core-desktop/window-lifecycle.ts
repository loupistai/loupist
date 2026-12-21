import { isSystemSessionEnding } from '../crash-reporting/process-exits/expected-teardown-state'
import { traceLifecycle } from '../updater/lifecycle/update-trace'
import { mainWindowWebContents } from '../window/app-window-registry'
import { lifecycle, LifecycleError } from './lifecycle-coordinator'

export function admitWindowAction(
  intent: 'window-close' | 'renderer-reload' | 'relaunch' | 'bundle-replaced-recovery'
) {
  if (isSystemSessionEnding()) {
    return true
  }
  try {
    if (lifecycle.installing || intent !== 'window-close') {
      lifecycle.assertOpen()
    }
    if (!lifecycle.sealed) {
      lifecycle.assertSafe(intent)
    }
    return true
  } catch (error) {
    const code = error instanceof LifecycleError ? error.code : 'unexpected'
    traceLifecycle(code)
    mainWindowWebContents()?.send('loupist-updates:refused', code)
    if (intent === 'relaunch' || intent === 'bundle-replaced-recovery') {
      throw error
    }
    return false
  }
}
