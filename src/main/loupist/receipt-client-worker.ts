import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../worker-threads/worker-thread-entry-path'

export function spawnReceiptWorker(directory: string) {
  return spawnWorkerThread(
    resolveWorkerThreadEntryPath(
      currentWorkerEntryLayout(__dirname),
      'loupist-receipts-worker-entry.js'
    ),
    { name: 'loupist-receipts', workerData: { directory } }
  )
}
