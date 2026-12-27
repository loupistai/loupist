import { isPlainRecord } from '../../../../shared/validation/plain-record'
import {
  ProfileStateRecoveryCommandError,
  profileStateRecoveryResponseSchema,
  type ProfileStateRecoveryRequest,
  type ProfileStateRecoveryResponse,
  type ProfileStateRollbackResult
} from '../../../../shared/orca-profiles/profile-state-recovery-command'
import { spawnWorkerThread } from '../../../worker-threads/worker-thread-spawn'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../../../worker-threads/worker-thread-entry-path'

/** No timeout or replay. A worker that did not reply may already have published the restore. */
export async function runProfileStateRecoveryWorker(
  request: ProfileStateRecoveryRequest,
  confirmStopped: () => Promise<void>,
  workerPath = resolveWorkerThreadEntryPath(
    currentWorkerEntryLayout(__dirname),
    'profile-state-backup-worker-entry.js'
  )
): Promise<ProfileStateRollbackResult> {
  return new Promise((resolve, reject) => {
    const worker = spawnWorkerThread(workerPath, {
      name: 'orca-profile-state-backup',
      workerData: { kind: 'recovery', request },
      execArgv: []
    })
    let phase: 'starting' | 'locked' | 'approved' | 'finished' = 'starting'
    let response: ProfileStateRecoveryResponse | undefined
    let failure: unknown
    async function confirm(): Promise<void> {
      try {
        await confirmStopped()
        if (phase === 'locked' && !failure) {
          phase = 'approved'
          worker.postMessage(true)
          return
        }
      } catch (error) {
        failure = error ?? new Error('Runtime check failed')
      }
      worker.postMessage(false)
    }
    worker.on('message', (message: unknown) => {
      if (phase === 'starting' && isPlainRecord(message) && message.kind === 'locked') {
        phase = 'locked'
        void confirm()
        return
      }
      const parsed = profileStateRecoveryResponseSchema.safeParse(message)
      if (!parsed.success || phase === 'finished' || (parsed.data.ok && phase !== 'approved')) {
        failure ??= new Error('Unexpected profile recovery worker response')
        worker.postMessage(false)
      } else {
        response = parsed.data
      }
      phase = 'finished'
    })
    worker.on('messageerror', () => {
      failure ??= new Error('Unreadable profile recovery worker response')
      worker.postMessage(false)
    })
    worker.on('error', (error) => {
      failure ??= error
    })
    worker.once('exit', (code) => {
      phase = 'finished'
      if (failure || code !== 0 || !response) {
        reject(failure ?? new Error(`Profile recovery worker exited without completion (${code})`))
      } else if (!response.ok) {
        reject(new ProfileStateRecoveryCommandError(response.code, response.message))
      } else {
        resolve(response.result)
      }
    })
  })
}
