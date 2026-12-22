import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { installWorkerSendLedger } from '../../worker-threads/worker-send-ledger'
import { parentPort, workerData } from 'node:worker_threads'
import type { Request, Reply } from './protocol'
import { connect } from './database'

installWorkerSendLedger('loupist-storage')
const port = parentPort
let db: Awaited<ReturnType<typeof connect>> | undefined
let pending = Promise.resolve()
port?.on('message', (request: Request) => {
  pending = pending.then(async () => {
    let reply: Reply = { id: request.id }
    try {
      if (request.op === 'close') {
        db?.close()
        db = undefined
      } else {
        const authorize = () => {
          if (request.cancelled && Atomics.load(request.cancelled, 0)) {
            throw new LoupistDomainError('denied')
          }
          const verdict = new Int32Array(new SharedArrayBuffer(4))
          port.postMessage({ id: request.id, verdict })
          Atomics.wait(verdict, 0, 0, 2000)
          if (Atomics.load(verdict, 0) !== 1) {
            throw new LoupistDomainError('denied')
          }
        }
        if (request.op === 'lens') {
          const { runLens } = await import('../lens-wiki/worker')
          reply.lens = runLens(workerData.directory, request.work, authorize)
        } else {
          db ??= await connect(workerData.directory)
          reply = db.run(request, authorize)
        }
      }
    } catch (error) {
      if (error instanceof LoupistDomainError) {
        reply.error = error.serialize()
      } else {
        console.error(
          '[Loupist] Storage operation failed',
          request.op,
          error instanceof Error ? error.name : 'unknown'
        )
        reply.error = { code: 'storage_unavailable', message: 'Storage unavailable' }
      }
    }
    port.postMessage(reply)
  })
})
port?.once('close', () => {
  void pending.then(() => db?.close())
})
