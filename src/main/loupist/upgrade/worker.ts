import { parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { installWorkerSendLedger } from '../../worker-threads/worker-send-ledger'
import { verify, UpgradeError } from '../../../shared/loupist/upgrade/compatibility'
import { metadata, requireCurrentRoot } from '../../../shared/loupist/upgrade/inventory'
import type { Addon } from './stage'

type Request = {
  root: string
  lock: string
  nonce: string
  probe?: boolean
  rollback: boolean
  interactive?: boolean
  cancelled: Int32Array
  addon?: Addon
}

async function upgradeWorker(port: MessagePort, request: Request) {
  try {
    const check = () => {
      const record = metadata(request.lock)
      verify(record && record.nonce === request.nonce && record.pid === process.pid)
    }
    if (request.probe) {
      check()
      requireCurrentRoot(request.root)
      check()
      port.postMessage({ ok: true })
      return
    }
    const { maintainRoot } = await import('./session')
    const approve = (profile: string, chartPath?: string) => {
      if (!request.interactive || Atomics.load(request.cancelled, 0)) {
        return false
      }
      const answer = new Int32Array(new SharedArrayBuffer(4))
      port.postMessage({ profile, answer, chartPath })
      Atomics.wait(answer, 0, 0)
      return Atomics.load(answer, 0) === 1
    }
    const result = await maintainRoot(request.root, {
      rollback: request.rollback,
      approvePortfolios: approve,
      approveCharts: request.interactive ? approve : undefined,
      cancelled: () => Atomics.load(request.cancelled, 0) === 1,
      addon: request.addon,
      check,
      progress: (phase, completed, total) => port.postMessage({ phase, completed, total })
    })
    port.postMessage({ ok: true, ...result })
  } catch (error) {
    port.postMessage({
      ok: false,
      code: error instanceof UpgradeError ? error.code : 'recovery_required'
    })
  } finally {
    port.close()
  }
}

installWorkerSendLedger('loupist-storage')
if (parentPort) {
  void upgradeWorker(parentPort, workerData)
}
